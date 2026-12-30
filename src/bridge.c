// One detector per Worker. scan() owns all detections until the next scan.
#include <emscripten/emscripten.h>
#include "apriltag.h"
#include "apriltag_pose.h"
#include "tag36h11.h"
#include <string.h>

#define MAX_PIXELS (1280 * 1280)
static uint8_t input[MAX_PIXELS * 4];
static apriltag_detector_t *detector;
static zarray_t *hits;

EMSCRIPTEN_KEEPALIVE
uint8_t *init(void) {
    if (!detector) {
        detector = apriltag_detector_create();
        detector->nthreads = 1;
        apriltag_detector_add_family_bits(detector, tag36h11_create(), 1);
    }
    return input;
}

EMSCRIPTEN_KEEPALIVE
int scan(int w, int h, int decimate, int refine, int rgba, int contrast) {
    if (!detector || w < 16 || h < 16 || w > 1280 || h > 1280 ||
        (decimate != 1 && decimate != 2)) return -1;
    if (hits) apriltag_detections_destroy(hits);
    if (rgba) {
        for (int i = 0; i < w*h; ++i) {
            uint8_t *p = input + 4*i;
            input[i] = (77*p[0] + 150*p[1] + 29*p[2] + 128) >> 8;
        }
    }
    detector->quad_decimate = decimate;
    detector->qtp.min_white_black_diff = contrast;
    detector->refine_edges = refine;
    image_u8_t image = { .width=w, .height=h, .stride=w, .buf=input };
    hits = apriltag_detector_detect(detector, &image);
    return zarray_size(hits);
}

static apriltag_detection_t *get(int index) {
    apriltag_detection_t *hit = NULL;
    if (hits && index >= 0 && index < zarray_size(hits)) zarray_get(hits, index, &hit);
    return hit;
}

EMSCRIPTEN_KEEPALIVE
double *details(int index) {
    static double out[11];
    apriltag_detection_t *hit = get(index);
    if (!hit) return NULL;
    out[0] = hit->id;
    out[1] = hit->hamming;
    out[2] = hit->decision_margin;
    memcpy(out+3, hit->p, 8*sizeof(double));
    return out;
}

// Row-major R, translation (m), object-space error. Missing second solution has t_z = 0.
EMSCRIPTEN_KEEPALIVE
double *poses(int index, double size, double fx, double fy, double cx, double cy) {
    static double out[26];
    apriltag_detection_info_t info = {get(index), size, fx, fy, cx, cy};
    if (!info.det) return NULL;
    apriltag_pose_t a[2] = {0};
    double err[2];
    estimate_tag_pose_orthogonal_iteration(&info, &err[0], &a[0], &err[1], &a[1], 20);
    memset(out, 0, sizeof(out));
    for (int k = 0; k < 2; k++) {
        if (!a[k].R) continue;
        memcpy(out+13*k, a[k].R->data, 9*sizeof(double));
        memcpy(out+13*k+9, a[k].t->data, 3*sizeof(double));
        out[13*k+12] = err[k];
        matd_destroy(a[k].R);
        matd_destroy(a[k].t);
    }
    return out;
}
