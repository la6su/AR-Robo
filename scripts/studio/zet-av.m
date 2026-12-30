// macOS ZET diagnostic. No audio or file output. The list operation never starts a session.
#import <AVFoundation/AVFoundation.h>
#include <signal.h>
#include <sys/stat.h>
#include <unistd.h>

static volatile sig_atomic_t stopping = 0;
static BOOL framed = NO;
static void stopCapture(int signalNumber) { stopping = 1; }

// Only the live test receives image bytes, through a separate anonymous pipe.
// stdout is reserved for timing data. Strip any row padding from NV12 planes.
static BOOL sendBytes(const uint8_t *base, size_t count) {
    while (count) {
        ssize_t n = write(3, base, count);
        if (n < 0 && errno == EINTR)
            continue;
        if (n <= 0)
            return NO;
        base += n;
        count -= n;
    }
    return YES;
}
static BOOL sendNV12(CVPixelBufferRef image) {
    if (CVPixelBufferGetPlaneCount(image) != 2)
        return NO;
    size_t width = CVPixelBufferGetWidth(image);
    for (int i = 0; i < 2; i++) {
        uint8_t *base = CVPixelBufferGetBaseAddressOfPlane(image, i);
        size_t rows = CVPixelBufferGetHeightOfPlane(image, i);
        size_t stride = CVPixelBufferGetBytesPerRowOfPlane(image, i);
        if (stride == width) {
            if (!sendBytes(base, width * rows))
                return NO;
        } else {
            for (size_t y = 0; y < rows; y++)
                if (!sendBytes(base + stride * y, width))
                    return NO;
        }
    }
    return YES;
}

static NSString *fourCC(OSType code) {
    char text[] = {code >> 24, code >> 16, code >> 8, code, 0};
    return [NSString stringWithUTF8String:text] ?: @"?";
}
static NSString *label(AVCaptureDeviceFormat *format) {
    CMFormatDescriptionRef desc = format.formatDescription;
    CMVideoDimensions size = CMVideoFormatDescriptionGetDimensions(desc);
    return [NSString stringWithFormat:@"%dx%d/%@", size.width, size.height,
                                      fourCC(CMFormatDescriptionGetMediaSubType(desc))];
}
static void printJSON(id obj) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:obj options:0 error:NULL];
    if (!data)
        exit(3);
    fwrite(data.bytes, 1, data.length, stdout);
    puts("");
    fflush(stdout);
}
static NSArray *formats(AVCaptureDevice *d) {
    NSMutableArray *out = NSMutableArray.array;
    for (AVCaptureDeviceFormat *f in d.formats) {
        NSMutableArray *rates = NSMutableArray.array;
        for (AVFrameRateRange *r in f.videoSupportedFrameRateRanges)
            [rates addObject:@[ @(r.minFrameRate), @(r.maxFrameRate) ]];
        [out addObject:@{@"index" : @(out.count), @"format" : label(f), @"fps" : rates}];
    }
    return out;
}
static NSArray *relative(NSArray *list) {
    NSMutableArray *out = NSMutableArray.array;
    for (NSNumber *v in list)
        [out addObject:@(round((v.doubleValue - [list.firstObject doubleValue]) * 1000) / 1000)];
    return out;
}
static NSString *labelForSample(CVPixelBufferRef image) {
    return [NSString stringWithFormat:@"%zux%zu/%@", CVPixelBufferGetWidth(image),
                                      CVPixelBufferGetHeight(image),
                                      fourCC(CVPixelBufferGetPixelFormatType(image))];
}
@interface Samples : NSObject <AVCaptureVideoDataOutputSampleBufferDelegate>
@property(nonatomic, strong) NSMutableArray *pts, *wall;
@property(nonatomic, copy) NSString *buffer;
@property(nonatomic, copy) NSString *pipeMode;
@property(nonatomic) BOOL failed;
@property(nonatomic) NSInteger dropped, identical;
@property(nonatomic, strong) NSData *last;
@end

@implementation Samples
- (void)captureOutput:(AVCaptureOutput *)output
    didDropSampleBuffer:(CMSampleBufferRef)sample
         fromConnection:(AVCaptureConnection *)connection {
    self.dropped++;
}
- (void)captureOutput:(AVCaptureOutput *)output
    didOutputSampleBuffer:(CMSampleBufferRef)sample
           fromConnection:(AVCaptureConnection *)connection {
    double now = CMTimeGetSeconds(CMClockGetTime(CMClockGetHostTimeClock())) * 1000;
    double pts = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sample)) * 1000;
    CVPixelBufferRef image = CMSampleBufferGetImageBuffer(sample);
    if (stopping || !image || !isfinite(pts))
        return;
    if (self.pipeMode && ![self.pipeMode isEqualToString:labelForSample(image)]) {
        self.failed = YES;
        stopping = 1;
        return;
    }
    if (!self.buffer)
        self.buffer = labelForSample(image);
    [self.pts addObject:@(pts)];
    [self.wall addObject:@(now)];
    // Compare 16 x 16 luma samples in RAM to catch repeated buffers. Save counts only.
    if (CVPixelBufferLockBaseAddress(image, kCVPixelBufferLock_ReadOnly) != kCVReturnSuccess)
        return;
    BOOL planar = CVPixelBufferIsPlanar(image);
    uint8_t *base =
        planar ? CVPixelBufferGetBaseAddressOfPlane(image, 0) : CVPixelBufferGetBaseAddress(image);
    size_t stride =
        planar ? CVPixelBufferGetBytesPerRowOfPlane(image, 0) : CVPixelBufferGetBytesPerRow(image);
    size_t w = CVPixelBufferGetWidth(image), h = CVPixelBufferGetHeight(image);
    uint8_t grid[256];
    for (int j = 0; j < 16; j++)
        for (int i = 0; i < 16; i++)
            grid[j * 16 + i] =
                base[((j * 2 + 1) * h / 32) * stride + ((i * 2 + 1) * w / 32) * (planar ? 1 : 2)];
    // Local Mac pipe only. The optional fixed 32-byte little-endian header
    // preserves the original PTS across skipped frames and the callback time.
    BOOL headerOK = YES;
    if (framed) {
        CFTypeRef matrix = CVBufferGetAttachment(image, kCVImageBufferYCbCrMatrixKey, NULL);
        struct {
            uint32_t seq, coefficients;
            double ptsMs, callbackMs, unixMs;
        } header = {(uint32_t)self.pts.count,
                    matrix && CFEqual(matrix, kCVImageBufferYCbCrMatrix_ITU_R_709_2) ? 709u : 601u,
                    pts, now, [NSDate date].timeIntervalSince1970 * 1000};
        _Static_assert(sizeof(header) == 32, "Unexpected NV12 header");
        headerOK = sendBytes((const uint8_t *)&header, sizeof(header));
    }
    if (self.pipeMode && (!headerOK || !sendNV12(image))) {
        self.failed = YES;
        stopping = 1;
    }
    CVPixelBufferUnlockBaseAddress(image, kCVPixelBufferLock_ReadOnly);
    NSData *current = [NSData dataWithBytes:grid length:sizeof grid];
    if ([self.last isEqualToData:current])
        self.identical++;
    self.last = current;
}
@end

static int probe(AVCaptureDevice *d, NSString *mode, int hz, int pipeSeconds) {
    AVCaptureDeviceFormat *format = nil;
    AVFrameRateRange *range = nil;
    for (AVCaptureDeviceFormat *f in d.formats) {
        if (![label(f) isEqualToString:mode])
            continue;
        for (AVFrameRateRange *r in f.videoSupportedFrameRateRanges)
            if (fabs(r.maxFrameRate - hz) < 0.01) {
                format = f;
                range = r;
                break;
            }
        if (range)
            break;
    }
    if (!range) {
        fprintf(stderr, "Unsupported ZET mode or rate\n");
        return 2;
    }
    NSError *error = nil;
    AVCaptureDeviceInput *input = [AVCaptureDeviceInput deviceInputWithDevice:d error:&error];
    if (!input) {
        fprintf(stderr, "%s\n", error.localizedDescription.UTF8String);
        return 2;
    }
    AVCaptureSession *session = AVCaptureSession.new;
    AVCaptureVideoDataOutput *output = AVCaptureVideoDataOutput.new;
    Samples *samples = Samples.new;
    if (pipeSeconds)
        samples.pipeMode = mode;
    samples.pts = NSMutableArray.array;
    samples.wall = NSMutableArray.array;
    dispatch_queue_t queue = dispatch_queue_create("zet-samples", DISPATCH_QUEUE_SERIAL);
    [output setSampleBufferDelegate:samples queue:queue];
    output.alwaysDiscardsLateVideoFrames = YES;
    [NSNotificationCenter.defaultCenter
        addObserverForName:AVCaptureSessionRuntimeErrorNotification
                    object:session
                     queue:nil
                usingBlock:^(NSNotification *note) {
                  NSLog(@"AVFoundation runtime error: %@", note.userInfo[AVCaptureSessionErrorKey]);
                }];
    [session beginConfiguration];
    [session addInput:input];
    [session addOutput:output];
    // Let the session apply the default preset before selecting a specific format.
    [session commitConfiguration];
    [session beginConfiguration];
    if (![d lockForConfiguration:&error]) {
        fprintf(stderr, "%s\n", error.localizedDescription.UTF8String);
        return 2;
    }
    @try {
        d.activeFormat = format;
        d.activeVideoMinFrameDuration = range.minFrameDuration;
        d.activeVideoMaxFrameDuration = range.minFrameDuration;
        output.videoSettings = @{
            (id)kCVPixelBufferPixelFormatTypeKey :
                @(CMFormatDescriptionGetMediaSubType(format.formatDescription))
        };
    } @catch (NSException *e) {
        [d unlockForConfiguration];
        fprintf(stderr, "%s\n", e.reason.UTF8String);
        return 2;
    }
    // Keep the configuration lock through startRunning and capture. On this Mac
    // releasing it before startup allowed the session to restore 1080p25.
    [session commitConfiguration];
    [session startRunning];
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:pipeSeconds ?: 8];
    while (deadline.timeIntervalSinceNow > 0 && !stopping && session.running) {
        if (!pipeSeconds) {
            __block BOOL done;
            dispatch_sync(queue, ^{
              done =
                  [samples.pts.lastObject doubleValue] - [samples.pts.firstObject doubleValue] >= 4000;
            });
            if (done)
                break;
        }
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.025]];
    }
    NSString *actual = label(d.activeFormat);
    double minMs = CMTimeGetSeconds(d.activeVideoMinFrameDuration) * 1000;
    double maxMs = CMTimeGetSeconds(d.activeVideoMaxFrameDuration) * 1000;
    [session stopRunning];
    [d unlockForConfiguration];
    [output setSampleBufferDelegate:nil queue:NULL];
    dispatch_sync(queue, ^{
                  });
    if (pipeSeconds)
        close(3);
    if (samples.failed) {
        fprintf(stderr, "Unexpected camera format or closed NV12 pipe\n");
        return 2;
    }
    if (samples.pts.count < 2) {
        fprintf(stderr, "No samples\n");
        return 2;
    }
    printJSON(@{
        @"requested" : mode,
        @"requestedFps" : @(hz),
        @"active" : actual,
        @"output" : samples.buffer,
        @"minDurationMs" : @(minMs),
        @"maxDurationMs" : @(maxMs),
        @"pts" : relative(samples.pts),
        @"arrival" : relative(samples.wall),
        @"dropped" : @(samples.dropped),
        @"identicalNeighbors" : @(samples.identical)
    });
    return 0;
}
int main(int argc, const char **argv) {
    @autoreleasepool {
        AVCaptureDeviceDiscoverySession *devices = [AVCaptureDeviceDiscoverySession
            discoverySessionWithDeviceTypes:@[ AVCaptureDeviceTypeExternal ]
                                  mediaType:AVMediaTypeVideo
                                   position:AVCaptureDevicePositionUnspecified];
        AVCaptureDevice *d = nil;
        for (AVCaptureDevice *camera in devices.devices)
            if ([camera.localizedName isEqualToString:@"ZET USB WEBCAM"])
                d = camera;
        if (!d) {
            fprintf(stderr, "ZET USB WEBCAM not found\n");
            return 1;
        }
        if (argc == 4 && !strcmp(argv[1], "probe"))
            return probe(d, @(argv[2]), atoi(argv[3]), 0);
        if (argc == 5 && (!strcmp(argv[1], "stream") || !strcmp(argv[1], "framed"))) {
            framed = !strcmp(argv[1], "framed");
            struct stat info;
            int seconds = atoi(argv[4]);
            if (seconds < 1 || seconds > 130 || ![@(argv[2]) hasSuffix:@"/420v"] || fstat(3, &info) ||
                !(S_ISFIFO(info.st_mode) || S_ISSOCK(info.st_mode)))
                return 2;
            signal(SIGTERM, stopCapture);
            signal(SIGPIPE, SIG_IGN);
            return probe(d, @(argv[2]), atoi(argv[3]), seconds);
        }
        if (argc != 1)
            return 2;
        printJSON(@{
            @"device" : d.localizedName,
            @"formats" : formats(d),
            @"current" : label(d.activeFormat),
            @"customExposure" : @([d isExposureModeSupported:AVCaptureExposureModeCustom]),
            @"minMs" : @(CMTimeGetSeconds(d.activeVideoMinFrameDuration) * 1000),
            @"maxMs" : @(CMTimeGetSeconds(d.activeVideoMaxFrameDuration) * 1000)
        });
    }
}
