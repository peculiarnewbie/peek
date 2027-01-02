// What Blood asks of MainActivity.java. BloodView only carries events the other way.
#include <jni.h>
#include <stdint.h>
#include <string.h>

static JavaVM *vm;
static jclass activity;
static jmethodID machines, desktop, place;

// Called on the thread that loads the library, where FindClass sees the app's classes.
int32_t peek_bridge_load(uint64_t java_vm) {
    vm = (JavaVM *)(uintptr_t)java_vm;
    JNIEnv *env = NULL;
    if ((*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6) != JNI_OK) return 0;
    jclass c = (*env)->FindClass(env, "dev/peek/blood/MainActivity");
    if (!c) return 0;
    activity = (*env)->NewGlobalRef(env, c);
    machines = (*env)->GetStaticMethodID(env, c, "machines", "()[B");
    desktop = (*env)->GetStaticMethodID(env, c, "desktop", "(I)V");
    place = (*env)->GetStaticMethodID(env, c, "place", "(FFFF)V");
    return machines && desktop && place;
}

// The rest run on BloodView's thread, which Java made.
static JNIEnv *env_now(void) {
    JNIEnv *env = NULL;
    return (*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6) == JNI_OK ? env : NULL;
}

// Lines of name, tab, host. Returns the size it needs.
uint64_t peek_bridge_machines(uint8_t *out, size_t cap) {
    JNIEnv *env = env_now();
    if (!env) return 0;
    jbyteArray data = (*env)->CallStaticObjectMethod(env, activity, machines);
    if ((*env)->ExceptionCheck(env) || !data) { (*env)->ExceptionClear(env); return 0; }
    jsize n = (*env)->GetArrayLength(env, data);
    if ((size_t)n <= cap) (*env)->GetByteArrayRegion(env, data, 0, n, (jbyte *)out);
    (*env)->DeleteLocalRef(env, data);
    return (uint64_t)n;
}

// Which machine's desktop to show, or -1 to leave it.
void peek_bridge_desktop(int32_t index) {
    JNIEnv *env = env_now();
    if (env) (*env)->CallStaticVoidMethod(env, activity, desktop, (jint)index);
}

// Where the desktop goes, in dp of the view.
void peek_bridge_place(float x, float y, float w, float h) {
    JNIEnv *env = env_now();
    if (env) (*env)->CallStaticVoidMethod(env, activity, place, x, y, w, h);
}
