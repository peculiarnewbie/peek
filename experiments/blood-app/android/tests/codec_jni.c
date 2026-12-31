// Benchmark only. Give the production decoder the same input and output as BitmapFactory.
#include <jni.h>
#include <stdbool.h>
#include <stdint.h>
extern bool peek_still(const uint8_t *, size_t, uint8_t *, size_t, uint64_t, uint64_t);

JNIEXPORT jboolean JNICALL Java_dev_peek_blood_InputTest_still(
    JNIEnv *env, jclass cls, jobject bytes, jobject pixels, jint w, jint h) {
    return peek_still((*env)->GetDirectBufferAddress(env, bytes),
                      (*env)->GetDirectBufferCapacity(env, bytes),
                      (*env)->GetDirectBufferAddress(env, pixels),
                      (*env)->GetDirectBufferCapacity(env, pixels), w, h);
}
