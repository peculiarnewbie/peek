// JNI lifetime is exactly one BloodView worker. Each handle retains its own
// Activity, so an old socket cannot publish into a replacement Activity.
#include <jni.h>
#include <stdint.h>
#include <stdbool.h>
#include <time.h>

static JavaVM *vm;
JavaVM *peek_vm(void) { return vm; }
static jclass activity;
static jfieldID current, options;
static jmethodID command, place, present, shutdown, read_pref;

static JNIEnv *env_now(void) {
    JNIEnv *env = NULL;
    (*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6);
    return env;
}

int32_t peek_load(uint64_t java_vm) {
    vm = (JavaVM *)(uintptr_t)java_vm;
    JNIEnv *e = env_now();
    if (!e) return 0;
    jclass c = (*e)->FindClass(e, "dev/peek/blood/MainActivity");
    if (!c) return 0;
    activity = (*e)->NewGlobalRef(e, c);
    current = (*e)->GetStaticFieldID(e, c, "current", "Ldev/peek/blood/MainActivity;");
    options = (*e)->GetFieldID(e, c, "options", "I");
    read_pref = (*e)->GetMethodID(e, c, "read", "([B)[B");
    command = (*e)->GetMethodID(e, c, "command", "(IJJ[B[B)V");
    place = (*e)->GetMethodID(e, c, "place", "(FFFFFFFFFF)V");
    present = (*e)->GetMethodID(e, c, "present", "(Ljava/nio/ByteBuffer;II)Z");
    shutdown = (*e)->GetMethodID(e, c, "shutdown", "()V");
    return read_pref && current && options && command && place && present && shutdown;
}

uint64_t peek_attach(void) {
    JNIEnv *e = env_now();
    jobject obj = (*e)->GetStaticObjectField(e, activity, current);
    return (uintptr_t)(*e)->NewGlobalRef(e, obj);
}

void peek_release(uint64_t owner) {
    JNIEnv *e = env_now();
    (*e)->CallVoidMethod(e, (jobject)owner, shutdown);
    (*e)->DeleteGlobalRef(e, (jobject)owner);
}

uint32_t peek_options(uint64_t owner) {
    JNIEnv *e = env_now();
    return (*e)->GetIntField(e, (jobject)owner, options);
}

uint64_t peek_micros(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1000000uLL + t.tv_nsec / 1000;
}
uint64_t peek_now(void) { return peek_micros() / 1000; }

static jbyteArray array(JNIEnv *e, const uint8_t *p, size_t n) {
    if (!n) return NULL;
    jbyteArray result = (*e)->NewByteArray(e, n);
    if (result) (*e)->SetByteArrayRegion(e, result, 0, n, (const jbyte *)p);
    return result;
}

void peek_command(uint64_t owner, int32_t kind, uint64_t id, uint64_t at,
                  const uint8_t *data, size_t n, const uint8_t *extra, size_t m) {
    JNIEnv *e = env_now();
    jbyteArray a = array(e, data, n), b = array(e, extra, m);
    (*e)->CallVoidMethod(e, (jobject)owner, command, kind, (jlong)id, (jlong)at, a, b);
    (*e)->DeleteLocalRef(e, a);
    (*e)->DeleteLocalRef(e, b);
}

void peek_place(uint64_t owner, float left, float top, float width, float height,
                float x, float y, float w, float h, float cx, float cy) {
    JNIEnv *e = env_now();
    (*e)->CallVoidMethod(e, (jobject)owner, place, left, top, width, height, x, y, w, h, cx, cy);
}

bool peek_present(uint64_t owner, const uint8_t *data, size_t n, uint64_t w, uint64_t h) {
    JNIEnv *e = env_now();
    jobject buf = (*e)->NewDirectByteBuffer(e, (void *)data, n);
    if (!buf) return false;
    bool ok = (*e)->CallBooleanMethod(e, (jobject)owner, present, buf, (jint)w, (jint)h);
    (*e)->DeleteLocalRef(e, buf);
    return ok;
}

uint64_t peek_read(uint64_t owner, const uint8_t *key, size_t n, uint8_t *out, size_t cap) {
    JNIEnv *e = env_now();
    jbyteArray name = array(e, key, n);
    jbyteArray data = (*e)->CallObjectMethod(e, (jobject)owner, read_pref, name);
    size_t size = data ? (*e)->GetArrayLength(e, data) : 0;
    if (size && size <= cap) (*e)->GetByteArrayRegion(e, data, 0, size, (jbyte *)out);
    (*e)->DeleteLocalRef(e, name);
    (*e)->DeleteLocalRef(e, data);
    return size;
}

uint64_t peek_wall(void) {
    struct timespec t;
    clock_gettime(CLOCK_REALTIME, &t);
    return t.tv_sec * 1000uLL + t.tv_nsec / 1000000;
}
