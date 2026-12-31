#include "quickjs.h"
#include <stdatomic.h>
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
    atomic_int interrupted;
} HQJS;

static int hqjs_interrupt_handler(JSContext *ctx, void *opaque) {
    (void)ctx;
    HQJS *eng = (HQJS *)opaque;
    if (!eng) return 0;
    return atomic_load_explicit(&eng->interrupted, memory_order_acquire) != 0;
}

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
    OP_ENCODE_PNG = 16,
    OP_INSPECT_IMAGE = 17,
    OP_PREPLACE_PIPELINE = 18,
    OP_ENCODE_JPEG = 19,
    OP_DECODE_PNG = 20,
    OP_BOX_DOWNSCALE = 21,
    OP_CONVERT_SRGB_PNG = 22,
    OP_SHA256_HEX = 23,
    OP_OUTPAINT_MIRROR_BLUR = 24,
    OP_UPSCALE_MASK = 25,
    OP_FS_READ_BINARY = 26,
    OP_FS_WRITE_BINARY = 27,
    OP_PS_CAPTURE_PIXELS = 28,
    OP_RESTORE_CANVAS = 29,
    OP_PS_PLACE_COMPOUND = 30,
    OP_PS_PUT_MASK = 31,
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

// Extracts raw pointer and byte length from any TypedArray or ArrayBuffer without copying.
// If *out_ab is not JS_UNDEFINED, caller must JS_FreeValue(ctx, *out_ab) after use.
static int get_binary_view(
    JSContext *ctx,
    JSValueConst val,
    JSValue *out_ab,
    const uint8_t **out_ptr,
    size_t *out_len
) {
    *out_ab = JS_UNDEFINED;
    *out_ptr = NULL;
    *out_len = 0;

    size_t byte_offset = 0, byte_length = 0, bytes_per_el = 0;
    JSValue ab = JS_GetTypedArrayBuffer(ctx, val, &byte_offset, &byte_length, &bytes_per_el);
    if (!JS_IsException(ab)) {
        size_t ab_size = 0;
        uint8_t *ab_ptr = JS_GetArrayBuffer(ctx, &ab_size, ab);
        if (!ab_ptr || byte_offset + byte_length > ab_size) {
            JS_FreeValue(ctx, ab);
            return 0;
        }
        *out_ab = ab;
        *out_ptr = ab_ptr + byte_offset;
        *out_len = byte_length;
        return 1;
    }
    JSValue ex = JS_GetException(ctx);
    JS_FreeValue(ctx, ex);

    size_t ab_size = 0;
    uint8_t *ab_ptr = JS_GetArrayBuffer(ctx, &ab_size, val);
    if (!ab_ptr) {
        if (JS_IsException(val)) return 0;
        JSValue ex2 = JS_GetException(ctx);
        JS_FreeValue(ctx, ex2);
        return 0;
    }
    *out_ptr = ab_ptr;
    *out_len = ab_size;
    return 1;
}

static const char B64_ENC[65] =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

static const int8_t B64_DEC[128] = {
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-2,-2,-2,-2,-2,-1,-1,
    -1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,
    -2,-1,-1,-1,-1,-1,-1,-1,-1,-1,-1,62,-1,62,-1,63,
    52,53,54,55,56,57,58,59,60,61,-1,-1,-1,-3,-1,-1,
    -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9,10,11,12,13,14,
    15,16,17,18,19,20,21,22,23,24,25,-1,-1,-1,-1,63,
    -1,26,27,28,29,30,31,32,33,34,35,36,37,38,39,40,
    41,42,43,44,45,46,47,48,49,50,51,-1,-1,-1,-1,-1
};

// Native pure-C Base64 encoder operating directly on TypedArray / ArrayBuffer memory.
static JSValue js_native_bytes_to_base64(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_NewString(ctx, "");
    JSValue ab = JS_UNDEFINED;
    const uint8_t *src = NULL;
    size_t len = 0;
    if (!get_binary_view(ctx, argv[0], &ab, &src, &len)) {
        return JS_ThrowTypeError(ctx, "bytesToBase64 expects a TypedArray or ArrayBuffer");
    }
    if (len == 0) {
        if (!JS_IsUndefined(ab)) JS_FreeValue(ctx, ab);
        return JS_NewString(ctx, "");
    }
    size_t out_len = ((len + 2) / 3) * 4;
    char *out = (char *)malloc(out_len + 1);
    if (!out) {
        if (!JS_IsUndefined(ab)) JS_FreeValue(ctx, ab);
        return JS_ThrowOutOfMemory(ctx);
    }
    size_t i = 0, o = 0;
    while (i + 2 < len) {
        uint32_t v = ((uint32_t)src[i] << 16) | ((uint32_t)src[i + 1] << 8) | (uint32_t)src[i + 2];
        out[o]     = B64_ENC[(v >> 18) & 63];
        out[o + 1] = B64_ENC[(v >> 12) & 63];
        out[o + 2] = B64_ENC[(v >> 6) & 63];
        out[o + 3] = B64_ENC[v & 63];
        i += 3;
        o += 4;
    }
    size_t rem = len - i;
    if (rem == 1) {
        uint32_t b0 = src[i];
        out[o]     = B64_ENC[(b0 >> 2) & 63];
        out[o + 1] = B64_ENC[(b0 << 4) & 63];
        out[o + 2] = '=';
        out[o + 3] = '=';
        o += 4;
    } else if (rem == 2) {
        uint32_t pair = ((uint32_t)src[i] << 8) | (uint32_t)src[i + 1];
        out[o]     = B64_ENC[(pair >> 10) & 63];
        out[o + 1] = B64_ENC[(pair >> 4) & 63];
        out[o + 2] = B64_ENC[(pair << 2) & 63];
        out[o + 3] = '=';
        o += 4;
    }
    out[o] = '\0';
    if (!JS_IsUndefined(ab)) JS_FreeValue(ctx, ab);
    JSValue res = JS_NewStringLen(ctx, out, o);
    free(out);
    return res;
}

// Native pure-C Base64 decoder (standard + URL-safe, skips whitespace, optional maxBytes).
static JSValue js_native_base64_to_bytes(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_NewUint8ArrayCopy(ctx, NULL, 0);
    size_t in_len = 0;
    const char *in = JS_ToCStringLen(ctx, &in_len, argv[0]);
    if (!in) return JS_EXCEPTION;

    int64_t max_bytes = 0;
    if (argc >= 2 && !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1])) {
        if (JS_ToInt64(ctx, &max_bytes, argv[1]) < 0) {
            JS_FreeCString(ctx, in);
            return JS_EXCEPTION;
        }
    }
    if (in_len == 0) {
        JS_FreeCString(ctx, in);
        return JS_NewUint8ArrayCopy(ctx, NULL, 0);
    }

    size_t cap = (in_len / 4) * 3 + 4;
    uint8_t *out = (uint8_t *)malloc(cap);
    if (!out) {
        JS_FreeCString(ctx, in);
        return JS_ThrowOutOfMemory(ctx);
    }

    size_t out_idx = 0;
    size_t valid_chars = 0;
    int saw_pad = 0;
    uint32_t acc = 0;
    int bits = 0;

    for (size_t i = 0; i < in_len; i++) {
        unsigned char ch = (unsigned char)in[i];
        if (ch >= 128) {
            free(out);
            JS_FreeCString(ctx, in);
            return JS_ThrowTypeError(ctx, "Invalid non-ASCII character in base64 input");
        }
        int8_t v = B64_DEC[ch];
        if (v == -2) {
            continue; // ASCII whitespace
        }
        if (v == -3) {
            saw_pad = 1;
            valid_chars++;
            continue;
        }
        if (v < 0 || saw_pad) {
            free(out);
            JS_FreeCString(ctx, in);
            return JS_ThrowTypeError(ctx, "Invalid character in base64 input");
        }
        valid_chars++;
        acc = (acc << 6) | (uint32_t)v;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            if (max_bytes > 0 && (int64_t)out_idx >= max_bytes) {
                free(out);
                JS_FreeCString(ctx, in);
                return JS_ThrowRangeError(ctx, "Base64 payload exceeds maximum size");
            }
            out[out_idx++] = (uint8_t)((acc >> bits) & 0xff);
        }
    }
    JS_FreeCString(ctx, in);

    if (valid_chars > 0 && (valid_chars % 4) == 1) {
        free(out);
        return JS_ThrowTypeError(ctx, "Invalid base64 input length");
    }

    JSValue res = JS_NewUint8ArrayCopy(ctx, out, out_idx);
    free(out);
    return res;
}

// Native pure-C UTF-8 encoder using QuickJS's internal C string conversion (~1000x faster than JS loops).
static JSValue js_native_utf8_encode(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1 || JS_IsUndefined(argv[0])) {
        return JS_NewUint8ArrayCopy(ctx, NULL, 0);
    }
    size_t len = 0;
    const char *str = JS_ToCStringLen(ctx, &len, argv[0]);
    if (!str) return JS_EXCEPTION;
    JSValue res = JS_NewUint8ArrayCopy(ctx, (const uint8_t *)str, len);
    JS_FreeCString(ctx, str);
    return res;
}

// Native pure-C UTF-8 decoder directly from TypedArray / ArrayBuffer into a JS string.
static JSValue js_native_utf8_decode(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    (void)this_val;
    if (argc < 1) return JS_NewString(ctx, "");
    JSValue ab = JS_UNDEFINED;
    const uint8_t *src = NULL;
    size_t len = 0;
    if (!get_binary_view(ctx, argv[0], &ab, &src, &len)) {
        return JS_ThrowTypeError(ctx, "utf8Decode expects a TypedArray or ArrayBuffer");
    }
    JSValue res = (len > 0 && src) ? JS_NewStringLen(ctx, (const char *)src, len) : JS_NewString(ctx, "");
    if (!JS_IsUndefined(ab)) JS_FreeValue(ctx, ab);
    return res;
}

static JSValue js_native_dispatch(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv, int magic) {
    (void)this_val;
    HQJS *eng = (HQJS *)JS_GetContextOpaque(ctx);
    if (!eng || !eng->cb) return JS_UNDEFINED;

    int32_t a1 = 0, a2 = 0;
    const char *s1 = NULL, *s2 = NULL;
    size_t s1_len = 0, s2_len = 0;
    int free_s1 = 1;
    int free_s2 = 1;
    char *packed_s1 = NULL;
    JSValue held_ab = JS_UNDEFINED;
    int32_t int_meta[6] = {0, 0, 0, 0, 0, 0};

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
        if (argc >= 3 && !JS_IsNull(argv[2]) && !JS_IsUndefined(argv[2])) {
            const uint8_t *body_ptr = NULL;
            size_t body_len = 0;
            if (get_binary_view(ctx, argv[2], &held_ab, &body_ptr, &body_len)) {
                s2 = (const char *)body_ptr;
                s2_len = body_len;
                free_s2 = 0;
            }
        }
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
        if (argc >= 2) {
            const uint8_t *bin_ptr = NULL;
            size_t bin_len = 0;
            if (get_binary_view(ctx, argv[1], &held_ab, &bin_ptr, &bin_len)) {
                s1 = (const char *)bin_ptr;
                s1_len = bin_len;
                free_s1 = 0;
            } else {
                s1 = JS_ToCStringLen(ctx, &s1_len, argv[1]);
            }
        }
        if (argc >= 3) s2 = JS_ToCStringLen(ctx, &s2_len, argv[2]);
        if (argc >= 4) JS_ToInt32(ctx, &a2, argv[3]);
        break;
    case OP_ENCODE_PNG:
    case OP_ENCODE_JPEG:
    case OP_BOX_DOWNSCALE:
    case OP_UPSCALE_MASK:
        if (argc >= 5) {
            const uint8_t *pix_ptr = NULL;
            size_t pix_len = 0;
            if (!get_binary_view(ctx, argv[0], &held_ab, &pix_ptr, &pix_len)) {
                return JS_NULL;
            }
            JS_ToInt32(ctx, &int_meta[0], argv[1]);
            JS_ToInt32(ctx, &int_meta[1], argv[2]);
            JS_ToInt32(ctx, &int_meta[2], argv[3]);
            JS_ToInt32(ctx, &int_meta[3], argv[4]);
            s1 = (const char *)pix_ptr;
            s1_len = pix_len;
            free_s1 = 0;
            s2 = (const char *)int_meta;
            s2_len = 4 * sizeof(int32_t);
            free_s2 = 0;
        }
        break;
    case OP_OUTPAINT_MIRROR_BLUR:
        if (argc >= 7) {
            const uint8_t *pix_ptr = NULL;
            size_t pix_len = 0;
            if (!get_binary_view(ctx, argv[0], &held_ab, &pix_ptr, &pix_len)) {
                return JS_NULL;
            }
            for (int i = 0; i < 6; i++) {
                JS_ToInt32(ctx, &int_meta[i], argv[i + 1]);
            }
            s1 = (const char *)pix_ptr;
            s1_len = pix_len;
            free_s1 = 0;
            s2 = (const char *)int_meta;
            s2_len = 6 * sizeof(int32_t);
            free_s2 = 0;
        }
        break;
    case OP_DECODE_PNG:
        if (argc >= 1) {
            const uint8_t *bin_ptr = NULL;
            size_t bin_len = 0;
            if (!get_binary_view(ctx, argv[0], &held_ab, &bin_ptr, &bin_len)) {
                return JS_NULL;
            }
            s1 = (const char *)bin_ptr;
            s1_len = bin_len;
            free_s1 = 0;
        }
        if (argc >= 2 && !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1])) {
            JS_ToInt32(ctx, &a1, argv[1]); // maxEdge
        }
        break;
    case OP_CONVERT_SRGB_PNG:
        if (argc >= 2) {
            const uint8_t *bin_ptr = NULL;
            size_t bin_len = 0;
            if (!get_binary_view(ctx, argv[0], &held_ab, &bin_ptr, &bin_len)) {
                return JS_NULL;
            }
            s1 = (const char *)bin_ptr;
            s1_len = bin_len;
            free_s1 = 0;
            s2 = JS_ToCStringLen(ctx, &s2_len, argv[1]);
        }
        break;
    case OP_SHA256_HEX:
        if (argc >= 1) {
            const uint8_t *bin_ptr = NULL;
            size_t bin_len = 0;
            if (!get_binary_view(ctx, argv[0], &held_ab, &bin_ptr, &bin_len)) {
                return JS_ThrowTypeError(ctx, "sha256Hex expects a TypedArray or ArrayBuffer");
            }
            s1 = (const char *)bin_ptr;
            s1_len = bin_len;
            free_s1 = 0;
        }
        break;
    case OP_FS_READ_BINARY:
    case OP_PS_CAPTURE_PIXELS:
        if (argc >= 1) JS_ToInt32(ctx, &a1, argv[0]); // reqId
        if (argc >= 2) s1 = JS_ToCStringLen(ctx, &s1_len, argv[1]); // path or reqJson
        break;
    case OP_FS_WRITE_BINARY:
        if (argc >= 3) {
            JS_ToInt32(ctx, &a1, argv[0]); // reqId
            s1 = JS_ToCStringLen(ctx, &s1_len, argv[1]); // path
            const uint8_t *bin_ptr = NULL;
            size_t bin_len = 0;
            if (get_binary_view(ctx, argv[2], &held_ab, &bin_ptr, &bin_len)) {
                s2 = (const char *)bin_ptr;
                s2_len = bin_len;
                free_s2 = 0;
            }
            if (argc >= 4) a2 = JS_ToBool(ctx, argv[3]) ? 1 : 0; // append
        }
        break;
    case OP_RESTORE_CANVAS:
        if (argc >= 2) {
            const uint8_t *bin_ptr = NULL;
            size_t bin_len = 0;
            if (!get_binary_view(ctx, argv[0], &held_ab, &bin_ptr, &bin_len)) {
                return JS_NULL;
            }
            s1 = (const char *)bin_ptr;
            s1_len = bin_len;
            free_s1 = 0;
            s2 = JS_ToCStringLen(ctx, &s2_len, argv[1]);
        }
        break;
    case OP_PS_PLACE_COMPOUND:
        if (argc >= 3) {
            JS_ToInt32(ctx, &a1, argv[0]); // reqId
            size_t meta_len = 0;
            const char *meta_str = JS_ToCStringLen(ctx, &meta_len, argv[1]);
            if (!meta_str) return JS_EXCEPTION;
            JSValue ab_img = JS_UNDEFINED, ab_mask = JS_UNDEFINED;
            const uint8_t *img_ptr = NULL, *mask_ptr = NULL;
            size_t img_len = 0, mask_len = 0;
            if (!JS_IsNull(argv[2]) && !JS_IsUndefined(argv[2])) {
                get_binary_view(ctx, argv[2], &ab_img, &img_ptr, &img_len);
            }
            if (argc >= 4 && !JS_IsNull(argv[3]) && !JS_IsUndefined(argv[3])) {
                get_binary_view(ctx, argv[3], &ab_mask, &mask_ptr, &mask_len);
            }
            size_t total = 12 + meta_len + img_len + mask_len;
            packed_s1 = (char *)malloc(total);
            if (packed_s1) {
                uint32_t lens[3] = { (uint32_t)meta_len, (uint32_t)img_len, (uint32_t)mask_len };
                size_t pos = 0;
                memcpy(packed_s1 + pos, &lens[0], 4); pos += 4;
                if (meta_len > 0) { memcpy(packed_s1 + pos, meta_str, meta_len); pos += meta_len; }
                memcpy(packed_s1 + pos, &lens[1], 4); pos += 4;
                if (img_len > 0) { memcpy(packed_s1 + pos, img_ptr, img_len); pos += img_len; }
                memcpy(packed_s1 + pos, &lens[2], 4); pos += 4;
                if (mask_len > 0) { memcpy(packed_s1 + pos, mask_ptr, mask_len); pos += mask_len; }
                s1 = packed_s1;
                s1_len = total;
                free_s1 = 0;
            }
            JS_FreeCString(ctx, meta_str);
            if (!JS_IsUndefined(ab_img)) JS_FreeValue(ctx, ab_img);
            if (!JS_IsUndefined(ab_mask)) JS_FreeValue(ctx, ab_mask);
            if (!packed_s1) return JS_ThrowOutOfMemory(ctx);
        }
        break;
    case OP_PS_PUT_MASK:
        if (argc >= 4) {
            JS_ToInt32(ctx, &a1, argv[0]); // reqId
            a2 = JS_ToBool(ctx, argv[1]) ? 1 : 0; // isLayerMask
            s1 = JS_ToCStringLen(ctx, &s1_len, argv[2]); // reqJson
            const uint8_t *bin_ptr = NULL;
            size_t bin_len = 0;
            if (get_binary_view(ctx, argv[3], &held_ab, &bin_ptr, &bin_len)) {
                s2 = (const char *)bin_ptr;
                s2_len = bin_len;
                free_s2 = 0;
            }
        }
        break;
    case OP_NOTIFY_BOOT:
        if (argc >= 1) a1 = JS_ToBool(ctx, argv[0]) ? 1 : 0;
        if (argc >= 2) s1 = JS_ToCStringLen(ctx, &s1_len, argv[1]);
        break;
    case OP_NOTIFY_FLUSH_DONE:
        if (argc >= 1) JS_ToInt32(ctx, &a1, argv[0]);
        if (argc >= 2) a2 = JS_ToBool(ctx, argv[1]) ? 1 : 0;
        break;
    case OP_INSPECT_IMAGE:
        if (argc >= 1) {
            const uint8_t *bin_ptr = NULL;
            size_t bin_len = 0;
            if (!get_binary_view(ctx, argv[0], &held_ab, &bin_ptr, &bin_len)) {
                return JS_NULL;
            }
            s1 = (const char *)bin_ptr;
            s1_len = bin_len;
            free_s1 = 0;
        }
        if (argc >= 2 && !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1])) {
            s2 = JS_ToCStringLen(ctx, &s2_len, argv[1]);
        }
        break;
    case OP_PREPLACE_PIPELINE:
        if (argc >= 4) {
            JS_ToInt32(ctx, &a1, argv[0]); // reqId
            size_t meta_len = 0;
            const char *meta_str = JS_ToCStringLen(ctx, &meta_len, argv[1]);
            if (!meta_str) return JS_EXCEPTION;

            JSValue ab_img = JS_UNDEFINED, ab_ref = JS_UNDEFINED, ab_mask = JS_UNDEFINED;
            const uint8_t *img_ptr = NULL, *ref_ptr = NULL, *mask_ptr = NULL;
            size_t img_len = 0, ref_len = 0, mask_len = 0;
            int ok_img = get_binary_view(ctx, argv[2], &ab_img, &img_ptr, &img_len);
            int ok_ref = get_binary_view(ctx, argv[3], &ab_ref, &ref_ptr, &ref_len);
            if (argc >= 5 && !JS_IsNull(argv[4]) && !JS_IsUndefined(argv[4])) {
                get_binary_view(ctx, argv[4], &ab_mask, &mask_ptr, &mask_len);
            }
            if (!ok_img || !ok_ref) {
                JS_FreeCString(ctx, meta_str);
                if (!JS_IsUndefined(ab_img)) JS_FreeValue(ctx, ab_img);
                if (!JS_IsUndefined(ab_ref)) JS_FreeValue(ctx, ab_ref);
                if (!JS_IsUndefined(ab_mask)) JS_FreeValue(ctx, ab_mask);
                return JS_ThrowTypeError(ctx, "runPrePlacement expects binary imageBytes and refData");
            }
            size_t total = 16 + meta_len + img_len + ref_len + mask_len;
            packed_s1 = (char *)malloc(total);
            if (packed_s1) {
                uint32_t lens[4] = { (uint32_t)meta_len, (uint32_t)img_len, (uint32_t)ref_len, (uint32_t)mask_len };
                size_t pos = 0;
                memcpy(packed_s1 + pos, &lens[0], 4); pos += 4;
                if (meta_len > 0) { memcpy(packed_s1 + pos, meta_str, meta_len); pos += meta_len; }
                memcpy(packed_s1 + pos, &lens[1], 4); pos += 4;
                if (img_len > 0) { memcpy(packed_s1 + pos, img_ptr, img_len); pos += img_len; }
                memcpy(packed_s1 + pos, &lens[2], 4); pos += 4;
                if (ref_len > 0) { memcpy(packed_s1 + pos, ref_ptr, ref_len); pos += ref_len; }
                memcpy(packed_s1 + pos, &lens[3], 4); pos += 4;
                if (mask_len > 0) { memcpy(packed_s1 + pos, mask_ptr, mask_len); pos += mask_len; }
                s1 = packed_s1;
                s1_len = total;
                free_s1 = 0;
            }
            JS_FreeCString(ctx, meta_str);
            if (!JS_IsUndefined(ab_img)) JS_FreeValue(ctx, ab_img);
            if (!JS_IsUndefined(ab_ref)) JS_FreeValue(ctx, ab_ref);
            if (!JS_IsUndefined(ab_mask)) JS_FreeValue(ctx, ab_mask);
            if (!packed_s1) return JS_ThrowOutOfMemory(ctx);
        }
        break;
    }

    char *out_ptr = NULL;
    size_t out_len = 0;
    eng->cb(eng->user_data, magic, a1, a2, s1, s1_len, s2, s2_len, &out_ptr, &out_len);

    if (packed_s1) free(packed_s1);
    if (s1 && free_s1) JS_FreeCString(ctx, s1);
    if (s2 && free_s2) JS_FreeCString(ctx, s2);
    if (!JS_IsUndefined(held_ab)) JS_FreeValue(ctx, held_ab);

    JSValue ret = JS_UNDEFINED;
    if (magic == OP_NOW_MS && out_ptr && out_len >= sizeof(double)) {
        double v = 0;
        memcpy(&v, out_ptr, sizeof(double));
        ret = JS_NewFloat64(ctx, v);
    } else if (
        magic == OP_ENCODE_PNG ||
        magic == OP_ENCODE_JPEG ||
        magic == OP_DECODE_PNG ||
        magic == OP_BOX_DOWNSCALE ||
        magic == OP_CONVERT_SRGB_PNG ||
        magic == OP_OUTPAINT_MIRROR_BLUR ||
        magic == OP_UPSCALE_MASK ||
        magic == OP_RESTORE_CANVAS
    ) {
        if (out_ptr && out_len > 0) {
            ret = JS_NewUint8ArrayCopy(ctx, (const uint8_t *)out_ptr, out_len);
        } else {
            ret = JS_NULL;
        }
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
    atomic_init(&eng->interrupted, 0);
    JS_SetContextOpaque(eng->ctx, eng);
    JS_SetInterruptHandler(eng->rt, hqjs_interrupt_handler, eng);

    JSValue global = JS_GetGlobalObject(eng->ctx);
    JSValue nat = JS_NewObject(eng->ctx);
    bind_native_fn(eng->ctx, nat, "log", OP_LOG, 2);
    bind_native_fn(eng->ctx, nat, "nowMs", OP_NOW_MS, 0);
    bind_native_fn(eng->ctx, nat, "setTimer", OP_SET_TIMER, 3);
    bind_native_fn(eng->ctx, nat, "clearTimer", OP_CLEAR_TIMER, 1);
    bind_native_fn(eng->ctx, nat, "randomBytesBase64", OP_RANDOM_B64, 1);
    bind_native_fn(eng->ctx, nat, "desktopCall", OP_DESKTOP_CALL, 3);
    bind_native_fn(eng->ctx, nat, "postToUI", OP_POST_TO_UI, 1);
    bind_native_fn(eng->ctx, nat, "fetchStart", OP_FETCH_START, 3);
    bind_native_fn(eng->ctx, nat, "fetchAbort", OP_FETCH_ABORT, 1);
    bind_native_fn(eng->ctx, nat, "wsConnect", OP_WS_CONNECT, 3);
    bind_native_fn(eng->ctx, nat, "wsSend", OP_WS_SEND, 3);
    bind_native_fn(eng->ctx, nat, "wsClose", OP_WS_CLOSE, 3);
    bind_native_fn(eng->ctx, nat, "decodeImage", OP_DECODE_IMAGE, 4);
    bind_native_fn(eng->ctx, nat, "encodePng", OP_ENCODE_PNG, 5);
    bind_native_fn(eng->ctx, nat, "encodeJpeg", OP_ENCODE_JPEG, 5);
    bind_native_fn(eng->ctx, nat, "decodePng", OP_DECODE_PNG, 2);
    bind_native_fn(eng->ctx, nat, "boxDownscaleRgba", OP_BOX_DOWNSCALE, 5);
    bind_native_fn(eng->ctx, nat, "convertSrgbPng", OP_CONVERT_SRGB_PNG, 2);
    bind_native_fn(eng->ctx, nat, "sha256Hex", OP_SHA256_HEX, 1);
    bind_native_fn(eng->ctx, nat, "outpaintMirrorBlur", OP_OUTPAINT_MIRROR_BLUR, 7);
    bind_native_fn(eng->ctx, nat, "upscaleMask", OP_UPSCALE_MASK, 5);
    bind_native_fn(eng->ctx, nat, "inspectImage", OP_INSPECT_IMAGE, 2);
    bind_native_fn(eng->ctx, nat, "runPrePlacement", OP_PREPLACE_PIPELINE, 5);
    bind_native_fn(eng->ctx, nat, "fsReadBinary", OP_FS_READ_BINARY, 2);
    bind_native_fn(eng->ctx, nat, "fsWriteBinary", OP_FS_WRITE_BINARY, 4);
    bind_native_fn(eng->ctx, nat, "psCapturePixels", OP_PS_CAPTURE_PIXELS, 2);
    bind_native_fn(eng->ctx, nat, "restoreCanvasPixels", OP_RESTORE_CANVAS, 2);
    bind_native_fn(eng->ctx, nat, "psPlaceCompound", OP_PS_PLACE_COMPOUND, 4);
    bind_native_fn(eng->ctx, nat, "psPutMask", OP_PS_PUT_MASK, 4);
    bind_native_fn(eng->ctx, nat, "notifyBoot", OP_NOTIFY_BOOT, 2);
    bind_native_fn(eng->ctx, nat, "notifyFlushDone", OP_NOTIFY_FLUSH_DONE, 2);
    JS_SetPropertyStr(eng->ctx, nat, "bytesToBase64", JS_NewCFunction(eng->ctx, js_native_bytes_to_base64, "bytesToBase64", 1));
    JS_SetPropertyStr(eng->ctx, nat, "base64ToBytes", JS_NewCFunction(eng->ctx, js_native_base64_to_bytes, "base64ToBytes", 2));
    JS_SetPropertyStr(eng->ctx, nat, "utf8Encode", JS_NewCFunction(eng->ctx, js_native_utf8_encode, "utf8Encode", 1));
    JS_SetPropertyStr(eng->ctx, nat, "utf8Decode", JS_NewCFunction(eng->ctx, js_native_utf8_decode, "utf8Decode", 1));
    JS_SetPropertyStr(eng->ctx, global, "__NATIVE__", nat);
    JS_FreeValue(eng->ctx, global);
    return eng;
}

HQJS_EXPORT void hqjs_set_interrupt(HQJS *eng, int32_t flag) {
    if (!eng) return;
    atomic_store_explicit(&eng->interrupted, flag ? 1 : 0, memory_order_release);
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

// Delivers a raw binary fetch chunk directly as Uint8Array (zero base64 / JSON).
HQJS_EXPORT int32_t hqjs_emit_fetch_chunk(
    HQJS *eng,
    int32_t req_id,
    const uint8_t *chunk,
    size_t chunk_len,
    char *err_buf,
    size_t err_cap
) {
    if (!eng) return -1;
    JS_UpdateStackTop(eng->rt);
    JSContext *ctx = eng->ctx;
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue events = JS_GetPropertyStr(ctx, global, "__HOST_EVENTS__");
    JSValue fn = JS_GetPropertyStr(ctx, events, "onFetchChunkRaw");
    JS_FreeValue(ctx, global);

    if (!JS_IsFunction(ctx, fn)) {
        JS_FreeValue(ctx, fn);
        JS_FreeValue(ctx, events);
        if (err_buf && err_cap) snprintf(err_buf, err_cap, "missing __HOST_EVENTS__.onFetchChunkRaw");
        return -1;
    }

    JSValue argv[2];
    argv[0] = JS_NewInt32(ctx, req_id);
    argv[1] = JS_NewUint8ArrayCopy(ctx, chunk, chunk_len);
    JSValue res = JS_Call(ctx, fn, events, 2, argv);
    JS_FreeValue(ctx, argv[0]);
    JS_FreeValue(ctx, argv[1]);
    JS_FreeValue(ctx, fn);
    JS_FreeValue(ctx, events);

    if (JS_IsException(res)) {
        write_err(ctx, err_buf, err_cap);
        return -1;
    }
    JS_FreeValue(ctx, res);
    return hqjs_drain_jobs(eng, err_buf, err_cap);
}

// Delivers decoded RGBA image pixels directly as Uint8Array (zero base64 / JSON).
HQJS_EXPORT int32_t hqjs_resolve_decode_image(
    HQJS *eng,
    int32_t req_id,
    int32_t ok,
    int32_t w,
    int32_t h,
    int32_t sw,
    int32_t sh,
    const uint8_t *rgba,
    size_t rgba_len,
    char *err_buf,
    size_t err_cap
) {
    if (!eng) return -1;
    JS_UpdateStackTop(eng->rt);
    JSContext *ctx = eng->ctx;
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue events = JS_GetPropertyStr(ctx, global, "__HOST_EVENTS__");
    JSValue fn = JS_GetPropertyStr(ctx, events, "onDecodeImageDoneRaw");
    JS_FreeValue(ctx, global);

    if (!JS_IsFunction(ctx, fn)) {
        JS_FreeValue(ctx, fn);
        JS_FreeValue(ctx, events);
        if (err_buf && err_cap) snprintf(err_buf, err_cap, "missing __HOST_EVENTS__.onDecodeImageDoneRaw");
        return -1;
    }

    JSValue argv[7];
    argv[0] = JS_NewInt32(ctx, req_id);
    argv[1] = JS_NewBool(ctx, ok != 0);
    argv[2] = JS_NewInt32(ctx, w);
    argv[3] = JS_NewInt32(ctx, h);
    argv[4] = JS_NewInt32(ctx, sw);
    argv[5] = JS_NewInt32(ctx, sh);
    argv[6] = (ok && rgba && rgba_len > 0) ? JS_NewUint8ArrayCopy(ctx, rgba, rgba_len) : JS_NULL;

    JSValue res = JS_Call(ctx, fn, events, 7, argv);
    for (int i = 0; i < 7; i++) JS_FreeValue(ctx, argv[i]);
    JS_FreeValue(ctx, fn);
    JS_FreeValue(ctx, events);

    if (JS_IsException(res)) {
        write_err(ctx, err_buf, err_cap);
        return -1;
    }
    JS_FreeValue(ctx, res);
    return hqjs_drain_jobs(eng, err_buf, err_cap);
}

// Delivers native pre-placement plan JSON + optional raw PNG overrideBytes & autoMaskBytes directly as Uint8Array.
HQJS_EXPORT int32_t hqjs_resolve_preplace(
    HQJS *eng,
    int32_t req_id,
    int32_t ok,
    const char *plan_json,
    size_t plan_len,
    const uint8_t *override_bytes,
    size_t override_len,
    const uint8_t *mask_bytes,
    size_t mask_len,
    char *err_buf,
    size_t err_cap
) {
    if (!eng) return -1;
    JS_UpdateStackTop(eng->rt);
    JSContext *ctx = eng->ctx;
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue events = JS_GetPropertyStr(ctx, global, "__HOST_EVENTS__");
    JSValue fn = JS_GetPropertyStr(ctx, events, "onPrePlaceDoneRaw");
    JS_FreeValue(ctx, global);

    if (!JS_IsFunction(ctx, fn)) {
        JS_FreeValue(ctx, fn);
        JS_FreeValue(ctx, events);
        if (err_buf && err_cap) snprintf(err_buf, err_cap, "missing __HOST_EVENTS__.onPrePlaceDoneRaw");
        return -1;
    }

    JSValue argv[5];
    argv[0] = JS_NewInt32(ctx, req_id);
    argv[1] = JS_NewBool(ctx, ok != 0);
    argv[2] = (plan_json && plan_len > 0) ? JS_NewStringLen(ctx, plan_json, plan_len) : JS_NewString(ctx, "");
    argv[3] = (ok && override_bytes && override_len > 0) ? JS_NewUint8ArrayCopy(ctx, override_bytes, override_len) : JS_NULL;
    argv[4] = (ok && mask_bytes && mask_len > 0) ? JS_NewUint8ArrayCopy(ctx, mask_bytes, mask_len) : JS_NULL;

    JSValue res = JS_Call(ctx, fn, events, 5, argv);
    for (int i = 0; i < 5; i++) JS_FreeValue(ctx, argv[i]);
    JS_FreeValue(ctx, fn);
    JS_FreeValue(ctx, events);

    if (JS_IsException(res)) {
        write_err(ctx, err_buf, err_cap);
        return -1;
    }
    JS_FreeValue(ctx, res);
    return hqjs_drain_jobs(eng, err_buf, err_cap);
}

// Delivers an async zero-Base64 binary I/O result (fsReadBinary, fsWriteBinary, psCapturePixels)
// directly to __HOST_EVENTS__.onBinaryCallDoneRaw(reqId, ok, metaOrErrStr, rawBytesOrNull).
HQJS_EXPORT int32_t hqjs_resolve_binary(
    HQJS *eng,
    int32_t req_id,
    int32_t ok,
    const char *meta_str,
    size_t meta_len,
    const uint8_t *raw_bytes,
    size_t raw_len,
    char *err_buf,
    size_t err_cap
) {
    if (!eng) return -1;
    JS_UpdateStackTop(eng->rt);
    JSContext *ctx = eng->ctx;
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue events = JS_GetPropertyStr(ctx, global, "__HOST_EVENTS__");
    JSValue fn = JS_GetPropertyStr(ctx, events, "onBinaryCallDoneRaw");
    JS_FreeValue(ctx, global);

    if (!JS_IsFunction(ctx, fn)) {
        JS_FreeValue(ctx, fn);
        JS_FreeValue(ctx, events);
        if (err_buf && err_cap) snprintf(err_buf, err_cap, "missing __HOST_EVENTS__.onBinaryCallDoneRaw");
        return -1;
    }

    JSValue argv[4];
    argv[0] = JS_NewInt32(ctx, req_id);
    argv[1] = JS_NewBool(ctx, ok != 0);
    argv[2] = (meta_str && meta_len > 0) ? JS_NewStringLen(ctx, meta_str, meta_len) : JS_NewString(ctx, "");
    argv[3] = (ok && raw_bytes && raw_len > 0) ? JS_NewUint8ArrayCopy(ctx, raw_bytes, raw_len) : JS_NULL;

    JSValue res = JS_Call(ctx, fn, events, 4, argv);
    for (int i = 0; i < 4; i++) JS_FreeValue(ctx, argv[i]);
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
