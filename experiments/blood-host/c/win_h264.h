// Media Foundation is optional (e.g. Windows N). Resolve just MFPlat on
// the worker and keep all COM objects in its multithreaded apartment.
#include <mfapi.h>
#include <mfidl.h>
#include <mferror.h>
#include <mftransform.h>
#include <codecapi.h>
#include <wmcodecdsp.h>

typedef struct {
    HMODULE module;
    __typeof__(&MFStartup) startup;
    __typeof__(&MFShutdown) shutdown;
    __typeof__(&MFCreateMediaType) media_type;
    __typeof__(&MFCreateSample) sample;
    __typeof__(&MFCreateMemoryBuffer) buffer;
    __typeof__(&MFTEnumEx) enumerate;
    bool com, started;
    IMFTransform *encoder;
    IMFActivate *activation;
    IMFMediaEventGenerator *events;
    ICodecAPI *codec;
    MFT_OUTPUT_STREAM_INFO info;
    uint32_t w, h, kbps;
    int64_t pts;
    bool needs_input;
} H264;

#define RELEASE(p) do { if (p) { (p)->lpVtbl->Release(p); (p) = NULL; } } while (0)
#define CHECK(call) do { HRESULT hr_ = (call); if (FAILED(hr_)) goto fail; } while (0)

static void h264_reset(H264 *s) {
    if (s->encoder) IMFTransform_ProcessMessage(s->encoder, MFT_MESSAGE_COMMAND_FLUSH, 0);
    RELEASE(s->codec);
    RELEASE(s->events);
    RELEASE(s->encoder);
    if (s->activation) IMFActivate_ShutdownObject(s->activation);
    RELEASE(s->activation);
    s->needs_input = false;
    s->pts = 0;
}

static void h264_close(H264 *s) {
    h264_reset(s);
    if (s->started) s->shutdown();
    if (s->module) FreeLibrary(s->module);
    if (s->com) CoUninitialize();
}

static void h264_property(H264 *s, const GUID *key, uint32_t n) {
    VARIANT value = {.vt = VT_UI4};
    value.ulVal = n;
    ICodecAPI_SetValue(s->codec, key, &value);
}

static bool h264_type(H264 *s, bool output) {
    IMFMediaType *t = NULL;
    CHECK(s->media_type(&t));
    CHECK(IMFMediaType_SetGUID(t, &MF_MT_MAJOR_TYPE, &MFMediaType_Video));
    CHECK(IMFMediaType_SetGUID(t, &MF_MT_SUBTYPE, output ? &MFVideoFormat_H264 : &MFVideoFormat_NV12));
    CHECK(IMFMediaType_SetUINT64(t, &MF_MT_FRAME_SIZE, ((UINT64)s->w << 32) | s->h));
    CHECK(IMFMediaType_SetUINT64(t, &MF_MT_FRAME_RATE, (60ULL << 32) | 1));
    CHECK(IMFMediaType_SetUINT64(t, &MF_MT_PIXEL_ASPECT_RATIO, (1ULL << 32) | 1));
    CHECK(IMFMediaType_SetUINT32(t, &MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive));
    if (output) {
        CHECK(IMFMediaType_SetUINT32(t, &MF_MT_AVG_BITRATE, s->kbps * 1000));
        CHECK(IMFMediaType_SetUINT32(t, &MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_ConstrainedBase));
        if (FAILED(IMFTransform_SetOutputType(s->encoder, 0, t, 0))) {
            CHECK(IMFMediaType_SetUINT32(t, &MF_MT_MPEG2_PROFILE, eAVEncH264VProfile_Base));
            CHECK(IMFTransform_SetOutputType(s->encoder, 0, t, 0));
        }
    } else {
        CHECK(IMFMediaType_SetUINT32(t, &MF_MT_DEFAULT_STRIDE, s->w));
        CHECK(IMFTransform_SetInputType(s->encoder, 0, t, 0));
    }
    RELEASE(t);
    return true;
fail:
    RELEASE(t);
    return false;
}

// Hardware MFTs are asynchronous. Keep a NeedInput event received before
// HaveOutput for the following frame. Reject encoders requiring lookahead.
static bool h264_event(H264 *s, MediaEventType wanted) {
    if (!s->events) return true;
    ULONGLONG end = GetTickCount64() + (s->pts ? 50 : 500);
    IMFMediaEvent *event = NULL;
    do {
        if (wanted == METransformNeedInput && s->needs_input) {
            s->needs_input = false;
            return true;
        }
        HRESULT hr = IMFMediaEventGenerator_GetEvent(s->events, MF_EVENT_FLAG_NO_WAIT, &event);
        if (hr == MF_E_NO_EVENTS_AVAILABLE) {
            Sleep(1);
            continue;
        }
        CHECK(hr);
        MediaEventType type;
        HRESULT status;
        CHECK(IMFMediaEvent_GetType(event, &type));
        CHECK(IMFMediaEvent_GetStatus(event, &status));
        RELEASE(event);
        CHECK(status);
        if (type == wanted) return true;
        if (type == METransformNeedInput) s->needs_input = true;
    } while (GetTickCount64() < end);
fail:
    RELEASE(event);
    return false;
}

// Require Annex B, with in-band SPS/PPS and an IDR for each random access
// point. Some drivers ignore the profile request or produce AVCC instead.
static int64_t h264_packet(const uint8_t *data, DWORD len, bool key) {
    bool sps = false, pps = false;
    if (len < 5 || data[0] || data[1] || (data[2] != 1 && (data[2] || data[3] != 1))) return -1;
    for (size_t i = 2; i + 1 < len; i++) {
        if (data[i] != 1 || data[i - 1] || data[i - 2]) continue;
        unsigned type = data[i + 1] & 31;
        if (type == 7) {
            if (i + 3 >= len || data[i + 2] != 66 || !(data[i + 3] & 0x40)) return -1;
            sps = true;
        }
        if (type == 8) pps = true;
        if (type == 5) return sps && pps ? ((int64_t)len << 1) | 1 : -1;
        if (type == 1) return key ? -1 : (int64_t)len << 1;
    }
    return -1;
}

static int64_t h264_encode(H264 *s, const Video *v) {
    IMFSample *input = NULL;
    IMFMediaBuffer *buf = NULL;
    MFT_OUTPUT_DATA_BUFFER output = {0};
    DWORD status, len, size = s->w * s->h * 3 / 2;
    BYTE *data;
    int64_t result = -1;
    if (!h264_event(s, METransformNeedInput)) return -1;
    if (v->key) h264_property(s, &CODECAPI_AVEncVideoForceKeyFrame, 1);
    uint32_t diff = v->kbps > s->kbps ? v->kbps - s->kbps : s->kbps - v->kbps;
    if (v->kbps && diff * 5 >= s->kbps) {
        s->kbps = v->kbps;
        h264_property(s, &CODECAPI_AVEncCommonMeanBitRate, s->kbps * 1000);
    }
    CHECK(s->sample(&input));
    CHECK(s->buffer(size, &buf));
    CHECK(IMFMediaBuffer_Lock(buf, &data, NULL, NULL));
    if (v->px) {
        convert_to_nv12_planes(v->px, s->w, s->h, v->stride, v->swap,
                               data, s->w, data + s->w * s->h, s->w);
    } else {
        memset(data, 128, size);
    }
    CHECK(IMFMediaBuffer_Unlock(buf));
    CHECK(IMFMediaBuffer_SetCurrentLength(buf, size));
    CHECK(IMFSample_AddBuffer(input, buf));
    RELEASE(buf);
    CHECK(IMFSample_SetSampleTime(input, s->pts));
    CHECK(IMFSample_SetSampleDuration(input, 166667));
    CHECK(IMFTransform_ProcessInput(s->encoder, 0, input, 0));
    RELEASE(input);
    if (!h264_event(s, METransformHaveOutput)) goto fail;
    if (!(s->info.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES)) {
        CHECK(s->sample(&output.pSample));
        CHECK(s->buffer(s->info.cbSize, &buf));
        CHECK(IMFSample_AddBuffer(output.pSample, buf));
        RELEASE(buf);
    }
    CHECK(IMFTransform_ProcessOutput(s->encoder, 0, 1, &output, &status));
    if (!output.pSample) goto fail;
    CHECK(IMFSample_ConvertToContiguousBuffer(output.pSample, &buf));
    CHECK(IMFMediaBuffer_Lock(buf, &data, NULL, &len));
    result = h264_packet(data, len, v->key || !s->pts);
    if (result > 0 && v->out) {
        if (len <= v->cap) memcpy(v->out, data, len);
        else result = -1;
    }
    IMFMediaBuffer_Unlock(buf);
    s->pts += 166667;
fail:
    RELEASE(buf);
    RELEASE(input);
    RELEASE(output.pSample);
    RELEASE(output.pEvents);
    return result;
}

static bool h264_configure(H264 *s, const Video *v) {
    IMFAttributes *attrs = NULL;
    CHECK(IMFTransform_GetAttributes(s->encoder, &attrs));
    UINT32 async = 0;
    IMFAttributes_GetUINT32(attrs, &MF_TRANSFORM_ASYNC, &async);
    if (async) {
        CHECK(IMFAttributes_SetUINT32(attrs, &MF_TRANSFORM_ASYNC_UNLOCK, TRUE));
        CHECK(IMFTransform_QueryInterface(s->encoder, &IID_IMFMediaEventGenerator, (void **)&s->events));
    }
    IMFAttributes_SetUINT32(attrs, &MF_LOW_LATENCY, TRUE);
    RELEASE(attrs);
    CHECK(IMFTransform_QueryInterface(s->encoder, &IID_ICodecAPI, (void **)&s->codec));
    VARIANT low = {.vt = VT_BOOL};
    low.boolVal = VARIANT_TRUE;
    ICodecAPI_SetValue(s->codec, &CODECAPI_AVLowLatencyMode, &low);
    h264_property(s, &CODECAPI_AVEncCommonRateControlMode, eAVEncCommonRateControlMode_CBR);
    h264_property(s, &CODECAPI_AVEncCommonQualityVsSpeed, 0);
    h264_property(s, &CODECAPI_AVEncMPVDefaultBPictureCount, 0);
    if (!h264_type(s, true) || !h264_type(s, false)) goto fail;
    CHECK(IMFTransform_GetOutputStreamInfo(s->encoder, 0, &s->info));
    CHECK(IMFTransform_ProcessMessage(s->encoder, MFT_MESSAGE_NOTIFY_BEGIN_STREAMING, 0));
    CHECK(IMFTransform_ProcessMessage(s->encoder, MFT_MESSAGE_NOTIFY_START_OF_STREAM, 0));
    // Trigger lazy driver startup and check for a complete first access unit
    // while the server is still sending tiles. The viewer starts with a new IDR.
    if (h264_encode(s, v) > 0) return true;
fail:
    RELEASE(attrs);
    h264_reset(s);
    return false;
}

static bool h264_open(H264 *s, const Video *v) {
    s->w = v->w;
    s->h = v->h;
    s->kbps = v->kbps;
    CHECK(CoInitializeEx(NULL, COINIT_MULTITHREADED));
    s->com = true;
    WCHAR path[MAX_PATH];
    UINT n = GetSystemDirectoryW(path, MAX_PATH);
    static const WCHAR suffix[] = L"\\mfplat.dll";
    if (!n || n > MAX_PATH - ARRAYSIZE(suffix)) return false;
    memcpy(path + n, suffix, sizeof(suffix));
    s->module = LoadLibraryExW(path, NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (!s->module) return false;
#define MF_PROC(field, name) do { \
    s->field = (__typeof__(s->field))GetProcAddress(s->module, #name); \
    if (!s->field) return false; \
} while (0)
    MF_PROC(startup, MFStartup);
    MF_PROC(shutdown, MFShutdown);
    MF_PROC(media_type, MFCreateMediaType);
    MF_PROC(sample, MFCreateSample);
    MF_PROC(buffer, MFCreateMemoryBuffer);
    MF_PROC(enumerate, MFTEnumEx);
#undef MF_PROC
    CHECK(s->startup(MF_VERSION, MFSTARTUP_LITE));
    s->started = true;

    MFT_REGISTER_TYPE_INFO format = {MFMediaType_Video, MFVideoFormat_H264};
    IMFActivate **list = NULL;
    UINT32 count = 0;
    if (SUCCEEDED(s->enumerate(MFT_CATEGORY_VIDEO_ENCODER,
            MFT_ENUM_FLAG_HARDWARE | MFT_ENUM_FLAG_SORTANDFILTER, NULL, &format, &list, &count))) {
        for (UINT32 i = 0; i < count; i++) {
            if (!s->encoder && SUCCEEDED(IMFActivate_ActivateObject(list[i], &IID_IMFTransform,
                                                                    (void **)&s->encoder))) {
                s->activation = list[i];
                list[i] = NULL;
                h264_configure(s, v);
            }
            RELEASE(list[i]);
        }
        CoTaskMemFree(list);
        if (s->encoder) return true;
    }
    CHECK(CoCreateInstance(&CLSID_CMSH264EncoderMFT, NULL, CLSCTX_INPROC_SERVER,
                           &IID_IMFTransform, (void **)&s->encoder));
    return h264_configure(s, v);
fail:
    return false;
}

#undef CHECK
#undef RELEASE
