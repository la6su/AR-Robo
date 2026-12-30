// Use the same grayscale decoder as the official AprilTag regression test.
#include <stdio.h>
#include "common/pjpeg.h"
int main(int argc, char **argv) {
    if (argc != 2) return 1;
    pjpeg_t *pj = pjpeg_create_from_file(argv[1], 0, NULL);
    if (!pj || pj->error || pj->ncomponents < 1) return 2;
    pjpeg_component_t *y = &pj->components[0];
    printf("GRAY %u %u\n", pj->width, pj->height);
    for (unsigned j=0; j<pj->height; j++) fwrite(y->data + j*y->stride, 1, pj->width, stdout);
    pjpeg_destroy(pj);
}
