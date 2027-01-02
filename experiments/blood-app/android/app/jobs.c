// Each connection has one FIFO decoder. Nothing lent by Blood escapes a
// call. A forgotten worker owns its slabs and Activity reference until exit.
#include <jni.h>
#include <stdbool.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>

extern bool peek_still(const uint8_t*, size_t, uint8_t*, size_t, uint64_t, uint64_t);
extern bool peek_video(const uint8_t*, size_t, uint8_t*, size_t, uint64_t, uint64_t,
                       bool, bool, uint64_t, uint64_t, bool, uint32_t);
extern void peek_forget(void);
extern JavaVM *peek_vm(void);
extern uint64_t peek_micros(void);

typedef struct {
    size_t start, size, offset, w, h, cw, ch;
    bool reset, avc, key;
    uint32_t micros;
} Job;

typedef struct {
    pthread_mutex_t lock;
    pthread_cond_t wake;
    bool stop, ready;
    JavaVM *vm;
    jobject activity;
    jmethodID done;
    uint64_t generation, finished;
    Job *jobs;
    uint8_t *input, *pixels;
    size_t count, bytes, capacity, allocated, area;
} Batch;

static void *worker(void *arg) {
    Batch *b = arg;
    JNIEnv *env;
    JavaVM *vm = b->vm;
    if ((*vm)->AttachCurrentThread(vm, &env, NULL) != JNI_OK) return NULL;
    pthread_mutex_lock(&b->lock);
    for (;;) {
        while (!b->ready && !b->stop) pthread_cond_wait(&b->wake, &b->lock);
        if (b->stop) break;
        b->ready = false;
        pthread_mutex_unlock(&b->lock);
        int error = 0;
        for (size_t i=0; i<b->count && !error; i++) {
            Job j = b->jobs[i];
            uint8_t *src = b->input+j.start, *dst = b->pixels+j.offset;
            size_t n = j.w*j.h*4;
            if (j.cw) {
                if (!peek_video(src,j.size,dst,n,j.w,j.h,j.reset,j.avc,j.cw,j.ch,j.key,j.micros)) error = 2;
            } else if (!peek_still(src,j.size,dst,n,j.w,j.h)) error = 1;
        }
        // Publish the writes before the event. The next batch starts only
        // when Blood has consumed this one, or on a new connection.
        pthread_mutex_lock(&b->lock);
        b->finished = peek_micros();
        b->bytes = b->count = 0;
        if (!b->stop) (*env)->CallVoidMethod(env,b->activity,b->done,(jlong)b->generation,error);
    }
    pthread_mutex_unlock(&b->lock);
    peek_forget();
    (*env)->DeleteGlobalRef(env,b->activity);
    (*vm)->DetachCurrentThread(vm);
    pthread_cond_destroy(&b->wake);
    pthread_mutex_destroy(&b->lock);
    free(b->jobs); free(b->input); free(b->pixels); free(b);
    return NULL;
}

uint64_t peek_worker(uint64_t owner, uint64_t generation) {
    Batch *b = calloc(1,sizeof(Batch));
    if (!b) return 0;
    JNIEnv *env;
    b->vm = peek_vm();
    (*b->vm)->GetEnv(b->vm,(void**)&env,JNI_VERSION_1_6);
    b->activity = (*env)->NewGlobalRef(env,(jobject)owner);
    jclass c = (*env)->GetObjectClass(env,b->activity);
    b->done = (*env)->GetMethodID(env,c,"decoded","(JI)V");
    (*env)->DeleteLocalRef(env,c);
    b->generation = generation;
    pthread_mutex_init(&b->lock,NULL);
    pthread_cond_init(&b->wake,NULL);
    pthread_t thread;
    if (pthread_create(&thread,NULL,worker,b)) {
        (*env)->DeleteGlobalRef(env,b->activity);
        pthread_cond_destroy(&b->wake);
        pthread_mutex_destroy(&b->lock);
        free(b);
        return 0;
    }
    pthread_detach(thread);
    return (uintptr_t)b;
}

bool peek_queue(uint64_t handle, const uint8_t *data, size_t size, uint64_t w, uint64_t h,
                bool reset, bool avc, uint64_t cw, uint64_t ch, bool key, uint32_t micros) {
    Batch *b = (Batch*)handle;
    if (b->count == b->capacity) {
        size_t n = b->capacity ? b->capacity*2 : 16;
        Job *p = realloc(b->jobs,n*sizeof(Job));
        if (!p) return false;
        b->jobs = p; b->capacity = n;
    }
    if (b->bytes + size > b->allocated) {
        size_t n = b->bytes + size + 65536;
        uint8_t *p = realloc(b->input,n);
        if (!p) return false;
        b->input = p; b->allocated = n;
    }
    size_t offset = b->count ? b->area : 0;
    b->area = offset + w*h*4;
    memcpy(b->input+b->bytes,data,size);
    b->jobs[b->count++] = (Job){b->bytes,size,offset,w,h,cw,ch,reset,avc,key,micros};
    b->bytes += size;
    return true;
}

bool peek_dispatch(uint64_t handle) {
    Batch *b = (Batch*)handle;
    uint8_t *p = realloc(b->pixels,b->area);
    if (!p) return false;
    b->pixels = p;
    pthread_mutex_lock(&b->lock);
    b->ready = true;
    pthread_cond_signal(&b->wake);
    pthread_mutex_unlock(&b->lock);
    return true;
}

uint64_t peek_result(uint64_t handle, uint8_t *pixels, size_t cap) {
    Batch *b = (Batch*)handle;
    pthread_mutex_lock(&b->lock);
    if (b->area <= cap) memcpy(pixels,b->pixels,b->area);
    uint64_t finished = b->finished;
    pthread_mutex_unlock(&b->lock);
    return finished;
}

void peek_cancel(uint64_t handle) {
    Batch *b = (Batch*)handle;
    if (!b) return;
    pthread_mutex_lock(&b->lock);
    b->stop = true;
    pthread_cond_signal(&b->wake);
    pthread_mutex_unlock(&b->lock);
}
