// luna-face: detects and embeds faces for People in Photos.
//
// lunad is a static musl binary and can't load ONNX Runtime's shared library,
// so the models run here: a small program linked against Alpine's
// libonnxruntime, started by lunad as `nobody` with memory and CPU caps, fed
// over stdin and answering on stdout. The detector is YuNet (MIT), the
// embedder is AuraFace-v1 (Apache-2.0); both are loaded once.
//
//   luna-face <models_dir>
//
// <models_dir> holds detector.onnx and embedder.onnx. Requests are one RGB8
// image at a time (width and height in little-endian u32, then RGB bytes);
// replies are a little-endian u32 face count followed by each face's
// normalised box, score, dimension and embedding. EOF on stdin ends the
// program with status 0. Any error writes a message to stderr and exits
// non-zero, and lunad starts a new worker if it still needs it.
//
// Build: see luna/os/lib/build-rootfs.d/03.frag (alpine:3.24, onnxruntime-dev).

#include "onnxruntime_c_api.h"

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

namespace {

const OrtApi* api = nullptr;
constexpr float kScoreThreshold = 0.75f;
constexpr float kNmsThreshold = 0.3f;
constexpr float kMinFacePx = 24.0f;
constexpr int kMaxFaces = 32;
constexpr int kFaceSide = 112;
constexpr int kEmbeddingDim = 512;
constexpr uint32_t kMaxImageSide = 4096;

// ArcFace's five-point reference landmarks for a 112x112 aligned crop,
// ordered left eye, right eye, nose, left mouth corner, right mouth corner
// in image coordinates (matching YuNet's landmark order).
constexpr double kArcfaceDst[5][2] = {
    {38.2946, 51.6963},
    {73.5318, 51.5014},
    {56.0252, 71.7366},
    {41.5493, 92.3655},
    {70.7299, 92.2041},
};

[[noreturn]] void die(const char* what) {
  std::fprintf(stderr, "luna-face: %s\n", what);
  std::exit(1);
}

void check(OrtStatus* status) {
  if (status) {
    std::fprintf(stderr, "luna-face: %s\n", api->GetErrorMessage(status));
    api->ReleaseStatus(status);
    std::exit(1);
  }
}

// Read exactly n bytes; false only on a clean EOF before the first byte.
bool read_exact_or_eof(void* buf, size_t n) {
  auto* p = static_cast<char*>(buf);
  size_t got = 0;
  while (got < n) {
    size_t r = std::fread(p + got, 1, n - got, stdin);
    if (r == 0) {
      if (got == 0 && std::feof(stdin)) return false;
      die("short request");
    }
    got += r;
  }
  return true;
}

void read_exact(void* buf, size_t n) {
  if (!read_exact_or_eof(buf, n)) die("short request");
}

uint32_t load_u32le(const unsigned char* b) {
  return static_cast<uint32_t>(b[0]) | (static_cast<uint32_t>(b[1]) << 8) |
         (static_cast<uint32_t>(b[2]) << 16) | (static_cast<uint32_t>(b[3]) << 24);
}

void write_u32le(FILE* out, uint32_t v) {
  unsigned char b[4] = {static_cast<unsigned char>(v & 0xff), static_cast<unsigned char>((v >> 8) & 0xff),
                        static_cast<unsigned char>((v >> 16) & 0xff),
                        static_cast<unsigned char>((v >> 24) & 0xff)};
  if (std::fwrite(b, 1, sizeof b, out) != sizeof b) die("write failed");
}

void write_f32le(FILE* out, float v) {
  uint32_t bits;
  std::memcpy(&bits, &v, sizeof bits);
  write_u32le(out, bits);
}

struct Session {
  OrtSession* handle = nullptr;

  Session(const OrtEnv* env, const std::string& path, OrtSessionOptions* opts) {
    OrtStatus* status = api->CreateSession(env, path.c_str(), opts, &handle);
    if (status) {
      std::fprintf(stderr, "luna-face: could not load %s: %s\n", path.c_str(), api->GetErrorMessage(status));
      api->ReleaseStatus(status);
      std::exit(1);
    }
  }
};

const float* tensor_data(OrtValue* value, size_t expected_count, const char* what) {
  OrtTensorTypeAndShapeInfo* info = nullptr;
  check(api->GetTensorTypeAndShape(value, &info));
  size_t count = 0;
  check(api->GetTensorShapeElementCount(info, &count));
  api->ReleaseTensorTypeAndShapeInfo(info);
  if (count != expected_count) {
    std::fprintf(stderr, "luna-face: %s has %zu elements, expected %zu\n", what, count, expected_count);
    std::exit(1);
  }
  void* raw = nullptr;
  check(api->GetTensorMutableData(value, &raw));
  return static_cast<const float*>(raw);
}

struct RawFace {
  float x1, y1, x2, y2, score;
  float kps[5][2];
};

struct FaceOut {
  float x1, y1, x2, y2, score;
  float kps[5][2];
  float embedding[kEmbeddingDim];
};

float clampf(float v, float lo, float hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

float iou(const RawFace& a, const RawFace& b) {
  const float ix1 = std::max(a.x1, b.x1);
  const float iy1 = std::max(a.y1, b.y1);
  const float ix2 = std::min(a.x2, b.x2);
  const float iy2 = std::min(a.y2, b.y2);
  const float iw = std::max(0.0f, ix2 - ix1);
  const float ih = std::max(0.0f, iy2 - iy1);
  const float inter = iw * ih;
  const float aa = std::max(0.0f, a.x2 - a.x1) * std::max(0.0f, a.y2 - a.y1);
  const float ab = std::max(0.0f, b.x2 - b.x1) * std::max(0.0f, b.y2 - b.y1);
  const float union_area = aa + ab - inter;
  return union_area > 0.0f ? inter / union_area : 0.0f;
}

void nms(std::vector<RawFace>& faces) {
  if (faces.size() <= 1) return;
  std::sort(faces.begin(), faces.end(), [](const RawFace& a, const RawFace& b) {
    if (a.score != b.score) return a.score > b.score;
    if (a.x1 != b.x1) return a.x1 < b.x1;
    if (a.y1 != b.y1) return a.y1 < b.y1;
    return a.x2 < b.x2;
  });
  std::vector<RawFace> keep;
  keep.reserve(faces.size());
  for (const RawFace& candidate : faces) {
    bool suppressed = false;
    for (const RawFace& kept : keep) {
      if (iou(candidate, kept) >= kNmsThreshold) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) keep.push_back(candidate);
  }
  faces.swap(keep);
}

// Warp the RGB image into a 112x112 upright crop using the five landmarks.
bool align_face(const std::vector<uint8_t>& rgb, uint32_t width, uint32_t height,
                const float kps[5][2], std::vector<uint8_t>& crop) {
  double src_cx = 0.0, src_cy = 0.0, dst_cx = 0.0, dst_cy = 0.0;
  for (int i = 0; i < 5; ++i) {
    src_cx += kps[i][0];
    src_cy += kps[i][1];
    dst_cx += kArcfaceDst[i][0];
    dst_cy += kArcfaceDst[i][1];
  }
  src_cx /= 5.0;
  src_cy /= 5.0;
  dst_cx /= 5.0;
  dst_cy /= 5.0;
  double denom = 0.0, a_num = 0.0, b_num = 0.0;
  for (int i = 0; i < 5; ++i) {
    const double sx = kps[i][0] - src_cx;
    const double sy = kps[i][1] - src_cy;
    const double dx = kArcfaceDst[i][0] - dst_cx;
    const double dy = kArcfaceDst[i][1] - dst_cy;
    denom += sx * sx + sy * sy;
    a_num += dx * sx + dy * sy;
    b_num += dy * sx - dx * sy;
  }
  if (denom < 1e-9) return false;
  const double p = a_num / denom;
  const double q = b_num / denom;
  const double tx = dst_cx - (p * src_cx - q * src_cy);
  const double ty = dst_cy - (q * src_cx + p * src_cy);
  const double det = p * p + q * q;
  if (det < 1e-12) return false;
  const double inv_det = 1.0 / det;

  crop.assign(static_cast<size_t>(kFaceSide * kFaceSide * 3), 0);
  for (int y = 0; y < kFaceSide; ++y) {
    for (int x = 0; x < kFaceSide; ++x) {
      const double dx = x - tx;
      const double dy = y - ty;
      const double sx = (p * dx + q * dy) * inv_det;
      const double sy = (-q * dx + p * dy) * inv_det;
      if (sx < 0.0 || sy < 0.0 || sx > static_cast<double>(width - 1) ||
          sy > static_cast<double>(height - 1)) {
        continue;
      }
      const int x0 = static_cast<int>(std::floor(sx));
      const int y0 = static_cast<int>(std::floor(sy));
      const int x1 = std::min(x0 + 1, static_cast<int>(width) - 1);
      const int y1 = std::min(y0 + 1, static_cast<int>(height) - 1);
      const float fx = static_cast<float>(sx - x0);
      const float fy = static_cast<float>(sy - y0);
      for (int c = 0; c < 3; ++c) {
        const auto at = [&](int xx, int yy) {
          return static_cast<float>(
              rgb[(static_cast<size_t>(yy) * width + static_cast<size_t>(xx)) * 3 + c]);
        };
        const float v00 = at(x0, y0);
        const float v10 = at(x1, y0);
        const float v01 = at(x0, y1);
        const float v11 = at(x1, y1);
        const float top = v00 + (v10 - v00) * fx;
        const float bottom = v01 + (v11 - v01) * fx;
        const float value = top + (bottom - top) * fy;
        crop[(static_cast<size_t>(y) * kFaceSide + static_cast<size_t>(x)) * 3 + c] =
            static_cast<uint8_t>(clampf(std::round(value), 0.0f, 255.0f));
      }
    }
  }
  return true;
}

}  // namespace

int main(int argc, char** argv) {
  if (argc != 2) {
    std::fprintf(stderr, "usage: luna-face <models_dir>\n");
    return 2;
  }
  const std::string dir = argv[1];
  const std::string detector_path = dir + "/detector.onnx";
  const std::string embedder_path = dir + "/embedder.onnx";

  api = OrtGetApiBase()->GetApi(ORT_API_VERSION);
  if (!api) die("this ONNX Runtime is too old");

  // One thread, no arena, no spinning: the box keeps serving files while this
  // works, and memory stays close to the models' own sizes.
  OrtEnv* env = nullptr;
  check(api->CreateEnv(ORT_LOGGING_LEVEL_ERROR, "luna-face", &env));
  OrtSessionOptions* options = nullptr;
  check(api->CreateSessionOptions(&options));
  check(api->SetIntraOpNumThreads(options, 1));
  check(api->SetInterOpNumThreads(options, 1));
  check(api->SetSessionExecutionMode(options, ORT_SEQUENTIAL));
  check(api->DisableCpuMemArena(options));
  check(api->DisableMemPattern(options));
  check(api->AddSessionConfigEntry(options, "session.intra_op.allow_spinning", "0"));
  // Keep just the model weights and the live tensors. ONNX Runtime's default
  // optimizations duplicate AuraFace's 261 MB of weights and push the worker
  // above 500 MB; the unoptimised graph measures about 330 MB and leaves room
  // on a 1 GB box. The embeddings are unchanged.
  check(api->SetSessionGraphOptimizationLevel(options, ORT_DISABLE_ALL));

  Session detector(env, detector_path, options);
  Session embedder(env, embedder_path, options);
  OrtMemoryInfo* memory = nullptr;
  check(api->CreateCpuMemoryInfo(OrtDeviceAllocator, OrtMemTypeDefault, &memory));

  std::vector<float> detector_input;
  std::vector<float> embedder_input(static_cast<size_t>(3 * kFaceSide * kFaceSide), 0.0f);
  std::vector<RawFace> raw_faces;
  std::vector<FaceOut> faces;

  const char* const detector_input_names[] = {"input"};
  const char* const detector_output_names[] = {
      "cls_8", "cls_16", "cls_32", "obj_8",  "obj_16", "obj_32",
      "bbox_8", "bbox_16", "bbox_32", "kps_8", "kps_16", "kps_32",
  };
  const char* const embedder_input_names[] = {"data"};
  const char* const embedder_output_names[] = {"1333"};

  // Ready: lunad waits for this byte so a model that fails to load is
  // reported at start, not on the first request.
  std::fputc('R', stdout);
  std::fflush(stdout);

  for (;;) {
    unsigned char head[4];
    if (!read_exact_or_eof(head, sizeof head)) break;
    const uint32_t width = load_u32le(head);
    read_exact(head, sizeof head);
    const uint32_t height = load_u32le(head);
    if (width == 0 || height == 0 || width > kMaxImageSide || height > kMaxImageSide) {
      die("bad image size");
    }
    const uint64_t pixel_bytes64 = static_cast<uint64_t>(width) * height * 3;
    if (pixel_bytes64 > static_cast<uint64_t>(SIZE_MAX)) die("image too large");
    const size_t pixel_bytes = static_cast<size_t>(pixel_bytes64);
    std::vector<uint8_t> rgb(pixel_bytes);
    read_exact(rgb.data(), pixel_bytes);

    const uint32_t pad_w = ((width - 1) / 32 + 1) * 32;
    const uint32_t pad_h = ((height - 1) / 32 + 1) * 32;
    if (pad_w > kMaxImageSide || pad_h > kMaxImageSide) die("image padding too large");
    detector_input.assign(static_cast<size_t>(3) * pad_w * pad_h, 0.0f);
    const size_t plane = static_cast<size_t>(pad_w) * pad_h;
    for (uint32_t y = 0; y < height; ++y) {
      for (uint32_t x = 0; x < width; ++x) {
        const size_t src = (static_cast<size_t>(y) * width + x) * 3;
        const size_t dst = static_cast<size_t>(y) * pad_w + x;
        // YuNet takes BGR pixels in [0, 255] in NCHW layout.
        detector_input[dst] = static_cast<float>(rgb[src + 2]);
        detector_input[plane + dst] = static_cast<float>(rgb[src + 1]);
        detector_input[2 * plane + dst] = static_cast<float>(rgb[src + 0]);
      }
    }
    int64_t detector_shape[] = {1, 3, static_cast<int64_t>(pad_h), static_cast<int64_t>(pad_w)};
    OrtValue* detector_value = nullptr;
    check(api->CreateTensorWithDataAsOrtValue(memory, detector_input.data(),
                                              detector_input.size() * sizeof(float), detector_shape, 4,
                                              ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT, &detector_value));
    std::vector<OrtValue*> det_outputs(12, nullptr);
    check(api->Run(detector.handle, nullptr, detector_input_names, &detector_value, 1,
                   detector_output_names, 12, det_outputs.data()));
    api->ReleaseValue(detector_value);

    raw_faces.clear();
    const int strides[3] = {8, 16, 32};
    for (int i = 0; i < 3; ++i) {
      const int s = strides[i];
      const uint32_t cols = pad_w / static_cast<uint32_t>(s);
      const uint32_t rows = pad_h / static_cast<uint32_t>(s);
      const size_t anchors = static_cast<size_t>(cols) * rows;
      const float* cls = tensor_data(det_outputs[i], anchors, detector_output_names[i]);
      const float* obj = tensor_data(det_outputs[i + 3], anchors, detector_output_names[i + 3]);
      const float* bbox = tensor_data(det_outputs[i + 6], anchors * 4, detector_output_names[i + 6]);
      const float* kps = tensor_data(det_outputs[i + 9], anchors * 10, detector_output_names[i + 9]);
      for (uint32_t r = 0; r < rows; ++r) {
        for (uint32_t c = 0; c < cols; ++c) {
          const size_t idx = static_cast<size_t>(r) * cols + c;
          const float cls_score = clampf(cls[idx], 0.0f, 1.0f);
          const float obj_score = clampf(obj[idx], 0.0f, 1.0f);
          const float score = std::sqrt(cls_score * obj_score);
          if (!std::isfinite(score) || score < kScoreThreshold) continue;
          const float cx = (static_cast<float>(c) + bbox[idx * 4 + 0]) * s;
          const float cy = (static_cast<float>(r) + bbox[idx * 4 + 1]) * s;
          const float bw = std::exp(bbox[idx * 4 + 2]) * s;
          const float bh = std::exp(bbox[idx * 4 + 3]) * s;
          if (!std::isfinite(cx) || !std::isfinite(cy) || !std::isfinite(bw) || !std::isfinite(bh)) continue;
          RawFace face{};
          face.x1 = cx - bw / 2.0f;
          face.y1 = cy - bh / 2.0f;
          face.x2 = cx + bw / 2.0f;
          face.y2 = cy + bh / 2.0f;
          face.score = score;
          if (face.x2 - face.x1 < kMinFacePx || face.y2 - face.y1 < kMinFacePx) continue;
          bool ok = true;
          for (int n = 0; n < 5; ++n) {
            face.kps[n][0] = (kps[idx * 10 + 2 * n] + static_cast<float>(c)) * s;
            face.kps[n][1] = (kps[idx * 10 + 2 * n + 1] + static_cast<float>(r)) * s;
            if (!std::isfinite(face.kps[n][0]) || !std::isfinite(face.kps[n][1])) ok = false;
          }
          if (ok) raw_faces.push_back(face);
        }
      }
    }
    for (OrtValue* value : det_outputs) api->ReleaseValue(value);

    nms(raw_faces);
    if (raw_faces.size() > static_cast<size_t>(kMaxFaces)) raw_faces.resize(kMaxFaces);

    faces.clear();
    faces.reserve(raw_faces.size());
    for (const RawFace& raw : raw_faces) {
      std::vector<uint8_t> crop;
      if (!align_face(rgb, width, height, raw.kps, crop)) continue;
      // AuraFace expects an aligned 112x112 RGB crop scaled to [-1, 1], NCHW.
      for (int y = 0; y < kFaceSide; ++y) {
        for (int x = 0; x < kFaceSide; ++x) {
          const size_t src = (static_cast<size_t>(y) * kFaceSide + x) * 3;
          const size_t dst = static_cast<size_t>(y) * kFaceSide + x;
          for (int c = 0; c < 3; ++c) {
            embedder_input[static_cast<size_t>(c) * kFaceSide * kFaceSide + dst] =
                (static_cast<float>(crop[src + c]) - 127.5f) / 127.5f;
          }
        }
      }
      int64_t embedder_shape[] = {1, 3, kFaceSide, kFaceSide};
      OrtValue* embedder_value = nullptr;
      check(api->CreateTensorWithDataAsOrtValue(
          memory, embedder_input.data(), embedder_input.size() * sizeof(float), embedder_shape, 4,
          ONNX_TENSOR_ELEMENT_DATA_TYPE_FLOAT, &embedder_value));
      OrtValue* embedder_output = nullptr;
      check(api->Run(embedder.handle, nullptr, embedder_input_names, &embedder_value, 1,
                     embedder_output_names, 1, &embedder_output));
      api->ReleaseValue(embedder_value);
      const float* embedding = tensor_data(embedder_output, kEmbeddingDim, embedder_output_names[0]);
      FaceOut out{};
      out.x1 = clampf(raw.x1, 0.0f, static_cast<float>(width));
      out.y1 = clampf(raw.y1, 0.0f, static_cast<float>(height));
      out.x2 = clampf(raw.x2, 0.0f, static_cast<float>(width));
      out.y2 = clampf(raw.y2, 0.0f, static_cast<float>(height));
      out.score = raw.score;
      double norm = 0.0;
      bool finite = true;
      for (int j = 0; j < kEmbeddingDim; ++j) {
        const float v = embedding[j];
        if (!std::isfinite(v)) finite = false;
        out.embedding[j] = v;
        norm += static_cast<double>(v) * v;
      }
      api->ReleaseValue(embedder_output);
      if (!finite || !(norm > 1e-12)) continue;
      const float inv_norm = static_cast<float>(1.0 / std::sqrt(norm));
      for (float& v : out.embedding) v *= inv_norm;
      if (out.x2 <= out.x1 || out.y2 <= out.y1) continue;
      faces.push_back(out);
    }

    write_u32le(stdout, static_cast<uint32_t>(faces.size()));
    for (const FaceOut& face : faces) {
      write_f32le(stdout, face.x1 / static_cast<float>(width));
      write_f32le(stdout, face.y1 / static_cast<float>(height));
      write_f32le(stdout, face.x2 / static_cast<float>(width));
      write_f32le(stdout, face.y2 / static_cast<float>(height));
      write_f32le(stdout, face.score);
      write_u32le(stdout, kEmbeddingDim);
      for (float v : face.embedding) write_f32le(stdout, v);
    }
    std::fflush(stdout);
  }

  api->ReleaseMemoryInfo(memory);
  api->ReleaseSession(detector.handle);
  api->ReleaseSession(embedder.handle);
  api->ReleaseSessionOptions(options);
  api->ReleaseEnv(env);
  return 0;
}
