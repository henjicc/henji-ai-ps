#include "quickjs.h"
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>

#ifdef _WIN32
#define HQJS_EXPORT __declspec(dllexport)
#else
#define HQJS_EXPORT __attribute__((visibility("default")))
#endif

// Unified host callback from JS -> Go via syscall.NewCallback.
// If Go returns a result buffer via *out_ptr / *out_len, it MUST allocate *out_ptr
// using hqjs_alloc() so this DLL frees it with the matching CRT heap.
typedef int32_t (*hqjs_host_cb)(
    uintptr_t user_data,
    int32_t op,
    int32_t a1,
    int32_t a2,
    const char *s1,
    size_t s1_len,
    const char *s2,
    size_t s2_len,
    char **out_ptr,
    size_t *out_len
);

typedef struct {
    JSRuntime *rt;
    JSContext *ctx;
    hqjs_host_cb cb;
    uintptr_t user_data;
} HQJS;

enum {
    OP_LOG = 1,
    OP_NOW_MS = 2,
    OP_SET_TIMER = 3,
    OP_CLEAR_TIMER = 4,
    OP_RANDOM_B64 = 5,
    OP_DESKTOP_CALL = 6,
    OP_POST_TO_UI = 7,
    OP_FETCH_START = 8,
    OP_FETCH_ABORT = 9,
    OP_WS_CONNECT = 10,
    OP_WS_SEND = 11,
    OP_WS_CLOSE = 12,
    OP_DECODE_IMAGE = 13,
    OP_NOTIFY_BOOT = 14,
    OP_NOTIFY_FLUSH_DONE = 15,
};

HQJS_EXPORT void *hqjs_alloc(size_t n) {
    return malloc(n ? n : 1);
}

HQJS_EXPORT void hqjs_free_buf(void *p) {
    free(p);
}

static void write_err(JSContext *ctx, char *err_buf, size_t err_cap) {
    if (!err_buf || err_cap == 0) return;
    err_buf[0] = '\0';
    JSValue ex = JS_GetException(ctx);
    const char *msg = JS_ToCString(ctx, ex);
    JSValue stack = JS_GetPropertyStr(ctx, ex, "stack");
    const char *st = JS_IsString(stack) ? JS_ToCString(ctx, stack) : NULL;
    if (msg && st) {
        snprintf(err_buf, err_cap, "%s\n%s", msg, st);
    } else if (msg) {
        snprintf(err_buf, err_cap, "%s", msg);
    } else {
        snprintf(err_buf, err_cap, "unknown JS exception");
    }
    if (msg) JS_FreeCString(ctx, msg);
    if (st) JS_FreeCString(ctx, st);
    JS_FreeValue(ctx, stack);
    JS_FreeValue(ctx, ex);
}

static JSValue js_native_dispatch(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv, int magic) {
    (void)this_val;
    HQJS *eng = (HQJS *)JS_GetContextOpaque(ctx);
    if (!eng || !eng->cb) return JS_UNDEFINED;

    int32_t a1 = 0, a2 = 0;
    const char *s1 = NULL, *s2 = NULL;
    size_t s1_len = 0, s2_len = 0;
    int free_s1 = 1;

    switch (magic) {
    case OP_LOG:
        if (argc >= 1) s1 = JS_ToCStringLen(ctx, &s1_len, argv[0]);
        if (argc >= 2) s2 = JS_ToCStringLen(ctx, &s2_len, argv[1]);
        break;
    case OP_NOW_MS:
        break;
    case OP_SET_TIMER:
        if (argc >= 1) JS_ToInt32(ctx, &a1, argv[0]);
        if (argc >= 2) JS_ToInt32(ctx, &a2, argv[1]);
        if (argc >= 3 && JS_ToBool(ctx, argv[2])) {
            s1 = "1";
            s1_len = 1;
            free_s1 = 0;
        }
        break;
    case OP_CLEAR_TIMER:
    case OP_RANDOM_B64:
    case OP_FETCH_ABORT:
        if (argc >= 1) JS_ToInt32(ctx, &a1, argv[0]);
        break;
    case OP_DESKTOP_CALL:
    case OP_WS_CONNECT:
        if (argc >= 1) JS_ToInt32(ctx, &a1, argv[0]);
        if (argc >= 2) s1 = JS_ToCStringLen(ctx, &s1_len, argv[1]);
        if (argc >= 3) s2 = JS_ToCStringLen(ctx, &s2_len, argv[2]);
        break;
    case OP_POST_TO_UI:
        if (argc >= 1) s1 = JS_ToCStringLen(ctx, &s1_len, argv[0]);
        break;
    case OP_FETCH_START:
        if (argc >= 1) JS_ToInt32(ctx, &a1, argv[0]);
        if (argc >= 2) s1 = JS_ToCStringLen(ctx, &s1_len, argv[1]);
        break;
    case OP_WS_SEND:
        if (argc >= 1) JS_ToInt32(ctx, &a1, argv[0]);
        if (argc >= 2) s1 = JS_ToCStringLen(ctx, &s1_len, argv[1]);
        if (argc >= 3) a2 = JS_ToBool(ctx, argv[2]) ? 1 : 0;
        break;
    case OP_WS_CLOSE:
        if (argc >= 1) JS_ToInt32(ctx, &a1, argv[0]);
        if (argc >= 2) JS_ToInt32(ctx, &a2, argv[1]);
        if (argc >= 3) s1 = JS_ToCStringLen(ctx, &s1_len, argv[2]);
        break;
    case OP_DECODE_IMAGE:
        if (argc >= 1) JS_ToInt32(ctx, &a1, argv[0]);
        if (argc >= 2) s1 = JS_ToCStringLen(ctx, &s1_len, argv[1]);
        if (argc >= 3) s2 = JS_ToCStringLen(ctx, &s2_len, argv[2]);
        if (argc >= 4) JS_ToInt32(ctx, &a2, argv[3]);
        break;
    case OP_NOTIFY_BOOT:
        if (argc >= 1) a1 = JS_ToBool(ctx, argv[0]) ? 1 : 0;
        if (argc >= 2) s1 = JS_ToCStringLen(ctx, &s1_len, argv[1]);
        break;
    case OP_NOTIFY_FLUSH_DONE:
        if (argc >= 1) JS_ToInt32(ctx, &a1, argv[0]);
        if (argc >= 2) a2 = JS_ToBool(ctx, argv[1]) ? 1 : 0;
        break;
    }

    char *out_ptr = NULL;
    size_t out_len = 0;
    eng->cb(eng->user_data, magic, a1, a2, s1, s1_len, s2, s2_len, &out_ptr, &out_len);

    if (s1 && free_s1) JS_FreeCString(ctx, s1);
    if (s2) JS_FreeCString(ctx, s2);

    JSValue ret = JS_UNDEFINED;
    if (magic == OP_NOW_MS && out_ptr && out_len >= sizeof(double)) {
        double v = 0;
        memcpy(&v, out_ptr, sizeof(double));
        ret = JS_NewFloat64(ctx, v);
    } else if (out_ptr) {
        ret = JS_NewStringLen(ctx, out_ptr, out_len);
    }
    if (out_ptr) free(out_ptr);
    return ret;
}

static void bind_native_fn(JSContext *ctx, JSValue obj, const char *name, int magic, int arg_len) {
    JSValue fn = JS_NewCFunctionMagic(ctx, js_native_dispatch, name, arg_len, JS_CFUNC_generic_magic, magic);
    JS_SetPropertyStr(ctx, obj, name, fn);
}

HQJS_EXPORT HQJS *hqjs_new(size_t memory_limit, size_t max_stack, hqjs_host_cb cb, uintptr_t user_data) {
    HQJS *eng = (HQJS *)calloc(1, sizeof(HQJS));
    if (!eng) return NULL;
    eng->rt = JS_NewRuntime();
    if (!eng->rt) { free(eng); return NULL; }
    if (memory_limit > 0) JS_SetMemoryLimit(eng->rt, memory_limit);
    JS_SetMaxStackSize(eng->rt, max_stack);
    eng->ctx = JS_NewContext(eng->rt);
    if (!eng->ctx) { JS_FreeRuntime(eng->rt); free(eng); return NULL; }
    eng->cb = cb;
    eng->user_data = user_data;
    JS_SetContextOpaque(eng->ctx, eng);

    JSValue global = JS_GetGlobalObject(eng->ctx);
    JSValue nat = JS_NewObject(eng->ctx);
    bind_native_fn(eng->ctx, nat, "log", OP_LOG, 2);
    bind_native_fn(eng->ctx, nat, "nowMs", OP_NOW_MS, 0);
    bind_native_fn(eng->ctx, nat, "setTimer", OP_SET_TIMER, 3);
    bind_native_fn(eng->ctx, nat, "clearTimer", OP_CLEAR_TIMER, 1);
    bind_native_fn(eng->ctx, nat, "randomBytesBase64", OP_RANDOM_B64, 1);
    bind_native_fn(eng->ctx, nat, "desktopCall", OP_DESKTOP_CALL, 3);
    bind_native_fn(eng->ctx, nat, "postToUI", OP_POST_TO_UI, 1);
    bind_native_fn(eng->ctx, nat, "fetchStart", OP_FETCH_START, 2);
    bind_native_fn(eng->ctx, nat, "fetchAbort", OP_FETCH_ABORT, 1);
    bind_native_fn(eng->ctx, nat, "wsConnect", OP_WS_CONNECT, 3);
    bind_native_fn(eng->ctx, nat, "wsSend", OP_WS_SEND, 3);
    bind_native_fn(eng->ctx, nat, "wsClose", OP_WS_CLOSE, 3);
    bind_native_fn(eng->ctx, nat, "decodeImage", OP_DECODE_IMAGE, 4);
    bind_native_fn(eng->ctx, nat, "notifyBoot", OP_NOTIFY_BOOT, 2);
    bind_native_fn(eng->ctx, nat, "notifyFlushDone", OP_NOTIFY_FLUSH_DONE, 2);
    JS_SetPropertyStr(eng->ctx, global, "__NATIVE__", nat);
    JS_FreeValue(eng->ctx, global);
    return eng;
}

HQJS_EXPORT void hqjs_free(HQJS *eng) {
    if (!eng) return;
    if (eng->ctx) JS_FreeContext(eng->ctx);
    if (eng->rt) JS_FreeRuntime(eng->rt);
    free(eng);
}

HQJS_EXPORT void hqjs_gc(HQJS *eng) {
    if (!eng || !eng->rt) return;
    JS_UpdateStackTop(eng->rt);
    JS_RunGC(eng->rt);
}

HQJS_EXPORT void hqjs_set_global_str(HQJS *eng, const char *name, const char *val, size_t val_len) {
    if (!eng) return;
    JS_UpdateStackTop(eng->rt);
    JSValue global = JS_GetGlobalObject(eng->ctx);
    JS_SetPropertyStr(eng->ctx, global, name, JS_NewStringLen(eng->ctx, val, val_len));
    JS_FreeValue(eng->ctx, global);
}

HQJS_EXPORT int32_t hqjs_drain_jobs(HQJS *eng, char *err_buf, size_t err_cap) {
    if (!eng) return -1;
    JS_UpdateStackTop(eng->rt);
    JSContext *pctx = NULL;
    for (;;) {
        int r = JS_ExecutePendingJob(eng->rt, &pctx);
        if (r == 0) return 0;
        if (r < 0) {
            write_err(pctx ? pctx : eng->ctx, err_buf, err_cap);
            return -1;
        }
    }
}

HQJS_EXPORT int32_t hqjs_eval(HQJS *eng, const char *filename, const char *code, size_t code_len, char *err_buf, size_t err_cap) {
    if (!eng) return -1;
    JS_UpdateStackTop(eng->rt);
    JSValue v = JS_Eval(eng->ctx, code, code_len, filename ? filename : "<eval>", JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(v)) {
        write_err(eng->ctx, err_buf, err_cap);
        return -1;
    }
    JS_FreeValue(eng->ctx, v);
    return hqjs_drain_jobs(eng, err_buf, err_cap);
}

HQJS_EXPORT int32_t hqjs_compile(HQJS *eng, const char *filename, const char *code, size_t code_len, uint8_t **out_bc, size_t *out_len, char *err_buf, size_t err_cap) {
    if (!eng) return -1;
    JS_UpdateStackTop(eng->rt);
    JSValue v = JS_Eval(eng->ctx, code, code_len, filename ? filename : "<compile>", JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_COMPILE_ONLY);
    if (JS_IsException(v)) {
        write_err(eng->ctx, err_buf, err_cap);
        return -1;
    }
    size_t sz = 0;
    uint8_t *buf = JS_WriteObject(eng->ctx, &sz, v, JS_WRITE_OBJ_BYTECODE);
    JS_FreeValue(eng->ctx, v);
    if (!buf) {
        write_err(eng->ctx, err_buf, err_cap);
        return -1;
    }
    uint8_t *copy = (uint8_t *)malloc(sz ? sz : 1);
    if (!copy) {
        js_free(eng->ctx, buf);
        return -1;
    }
    if (sz > 0) memcpy(copy, buf, sz);
    js_free(eng->ctx, buf);
    *out_bc = copy;
    *out_len = sz;
    return 0;
}

HQJS_EXPORT int32_t hqjs_eval_bytecode(HQJS *eng, const uint8_t *bc, size_t bc_len, char *err_buf, size_t err_cap) {
    if (!eng) return -1;
    JS_UpdateStackTop(eng->rt);
    JSValue obj = JS_ReadObject(eng->ctx, bc, bc_len, JS_READ_OBJ_BYTECODE);
    if (JS_IsException(obj)) {
        write_err(eng->ctx, err_buf, err_cap);
        return -1;
    }
    JSValue res = JS_EvalFunction(eng->ctx, obj);
    if (JS_IsException(res)) {
        write_err(eng->ctx, err_buf, err_cap);
        return -1;
    }
    JS_FreeValue(eng->ctx, res);
    return hqjs_drain_jobs(eng, err_buf, err_cap);
}

// Calls __HOST_EVENTS__[method](...JSON.parse(args_json)) and drains microtasks.
HQJS_EXPORT int32_t hqjs_emit_event(HQJS *eng, const char *method, const char *args_json, size_t args_len, char *err_buf, size_t err_cap) {
    if (!eng) return -1;
    JS_UpdateStackTop(eng->rt);
    JSContext *ctx = eng->ctx;
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue events = JS_GetPropertyStr(ctx, global, "__HOST_EVENTS__");
    JSValue fn = JS_GetPropertyStr(ctx, events, method);
    JS_FreeValue(ctx, global);

    if (!JS_IsFunction(ctx, fn)) {
        JS_FreeValue(ctx, fn);
        JS_FreeValue(ctx, events);
        if (err_buf && err_cap) snprintf(err_buf, err_cap, "missing __HOST_EVENTS__.%s", method);
        return -1;
    }

    JSValue arr = JS_ParseJSON(ctx, args_json, args_len, "<event>");
    if (JS_IsException(arr)) {
        JS_FreeValue(ctx, fn);
        JS_FreeValue(ctx, events);
        write_err(ctx, err_buf, err_cap);
        return -1;
    }

    int64_t len64 = 0;
    JS_GetLength(ctx, arr, &len64);
    int argc = (int)(len64 > 16 ? 16 : (len64 < 0 ? 0 : len64));
    JSValue argv[16];
    for (int i = 0; i < argc; i++) {
        argv[i] = JS_GetPropertyUint32(ctx, arr, (uint32_t)i);
    }
    JS_FreeValue(ctx, arr);

    JSValue res = JS_Call(ctx, fn, events, argc, argv);
    for (int i = 0; i < argc; i++) JS_FreeValue(ctx, argv[i]);
    JS_FreeValue(ctx, fn);
    JS_FreeValue(ctx, events);

    if (JS_IsException(res)) {
        write_err(ctx, err_buf, err_cap);
        return -1;
    }
    JS_FreeValue(ctx, res);
    return hqjs_drain_jobs(eng, err_buf, err_cap);
}

// Reads raw binary bytes directly from globalThis.__HENJI_BLOB_STORE__.get(url)
// with zero base64 or JSON serialization overhead.
// Returns 0 on success (caller frees *out_bytes via hqjs_free_buf), 1 if not found, -1 on error.
HQJS_EXPORT int32_t hqjs_read_blob(
    HQJS *eng,
    const char *url,
    size_t url_len,
    uint8_t **out_bytes,
    size_t *out_len,
    char *mime_buf,
    size_t mime_cap
) {
    if (!eng || !url || !out_bytes || !out_len) return -1;
    *out_bytes = NULL;
    *out_len = 0;
    if (mime_buf && mime_cap > 0) mime_buf[0] = '\0';

    JS_UpdateStackTop(eng->rt);
    JSContext *ctx = eng->ctx;
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue store = JS_GetPropertyStr(ctx, global, "__HENJI_BLOB_STORE__");
    JS_FreeValue(ctx, global);
    if (JS_IsUndefined(store) || JS_IsNull(store)) {
        JS_FreeValue(ctx, store);
        return 1;
    }
    JSValue get_fn = JS_GetPropertyStr(ctx, store, "get");
    if (!JS_IsFunction(ctx, get_fn)) {
        JS_FreeValue(ctx, get_fn);
        JS_FreeValue(ctx, store);
        return 1;
    }
    JSValue key = JS_NewStringLen(ctx, url, url_len);
    JSValue entry = JS_Call(ctx, get_fn, store, 1, &key);
    JS_FreeValue(ctx, key);
    JS_FreeValue(ctx, get_fn);
    JS_FreeValue(ctx, store);

    if (JS_IsException(entry)) {
        JSValue ex = JS_GetException(ctx);
        JS_FreeValue(ctx, ex);
        return -1;
    }
    if (JS_IsUndefined(entry) || JS_IsNull(entry)) {
        JS_FreeValue(ctx, entry);
        return 1;
    }

    if (mime_buf && mime_cap > 0) {
        JSValue type_val = JS_GetPropertyStr(ctx, entry, "type");
        if (JS_IsString(type_val)) {
            const char *m = JS_ToCString(ctx, type_val);
            if (m) {
                snprintf(mime_buf, mime_cap, "%s", m);
                JS_FreeCString(ctx, m);
            }
        }
        JS_FreeValue(ctx, type_val);
    }

    JSValue bytes_val = JS_GetPropertyStr(ctx, entry, "bytes");
    JS_FreeValue(ctx, entry);
    size_t byte_offset = 0, byte_length = 0, bytes_per_el = 0;
    JSValue ab = JS_GetTypedArrayBuffer(ctx, bytes_val, &byte_offset, &byte_length, &bytes_per_el);
    JS_FreeValue(ctx, bytes_val);
    if (JS_IsException(ab)) {
        JSValue ex = JS_GetException(ctx);
        JS_FreeValue(ctx, ex);
        return -1;
    }

    size_t ab_size = 0;
    uint8_t *ab_ptr = JS_GetArrayBuffer(ctx, &ab_size, ab);
    if (!ab_ptr || byte_offset + byte_length > ab_size) {
        JS_FreeValue(ctx, ab);
        return -1;
    }

    uint8_t *copy = (uint8_t *)malloc(byte_length ? byte_length : 1);
    if (!copy) {
        JS_FreeValue(ctx, ab);
        return -1;
    }
    if (byte_length > 0) {
        memcpy(copy, ab_ptr + byte_offset, byte_length);
    }
    JS_FreeValue(ctx, ab);
    *out_bytes = copy;
    *out_len = byte_length;
    return 0;
}
