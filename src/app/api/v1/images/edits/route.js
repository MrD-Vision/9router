
import sharp from "sharp";
import { handleImageGeneration } from "@/sse/handlers/imageGeneration.js";

export const runtime = "nodejs";

const MAX_IMAGE_DIMENSION = 511;

// Internal safety limits, not Cloudflare provider limits.
const MAX_IMAGE_FILE_BYTES = 15 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 30 * 1024 * 1024;
const MAX_INPUT_PIXELS = 40_000_000;

const SUPPORTED_FORMATS = new Set([
  "jpeg",
  "png",
  "webp",
]);

const SUPPORTED_EDIT_MODELS = new Set([
  "cf/@cf/black-forest-labs/flux-2-klein-4b",
  "cf/@cf/black-forest-labs/flux-2-klein-9b",
  "cf/@cf/black-forest-labs/flux-2-dev",
]);

function isUploadedFile(value) {
  return (
    value &&
    typeof value === "object" &&
    typeof value.arrayBuffer === "function" &&
    typeof value.name === "string" &&
    typeof value.size === "number"
  );
}

function badRequest(message, status = 400, extra = {}) {
  return Response.json(
    {
      error: {
        message,
        type: "invalid_request_error",
        ...extra,
      },
    },
    { status }
  );
}

export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

export async function POST(request) {
  const contentType = request.headers.get("content-type") || "";

  if (!contentType.toLowerCase().includes("multipart/form-data")) {
    return badRequest("Image edits require multipart/form-data");
  }

  let form;

  try {
    form = await request.formData();
  } catch {
    return badRequest("Invalid multipart image request");
  }

  const model = String(form.get("model") || "").trim();
  const prompt = String(form.get("prompt") || "").trim();

  if (!model) {
    return badRequest("Missing model");
  }

  if (!prompt) {
    return badRequest("Missing prompt");
  }

  if (!SUPPORTED_EDIT_MODELS.has(model)) {
    return badRequest(
      "Image editing currently supports Cloudflare FLUX.2 models only"
    );
  }

  const imageValues = [
    ...form.getAll("image[]"),
    ...form.getAll("image"),
  ];

  const files = imageValues.filter(isUploadedFile);

  if (files.length === 0) {
    return badRequest("At least one input image is required");
  }

  if (files.length > 4) {
    return badRequest(
      "Cloudflare FLUX.2 supports up to 4 reference images"
    );
  }

  if (form.has("mask")) {
    return badRequest(
      "Mask-based editing is not supported by this FLUX.2 adapter yet"
    );
  }

  // The request can override the server default.
  // Supported values: auto, reject.
  const requestedMode = form.get("resize_mode");
  const resizeMode = String(
    requestedMode ||
    process.env.FLUX2_IMAGE_RESIZE_MODE ||
    "auto"
  ).trim().toLowerCase();

  if (!["auto", "reject"].includes(resizeMode)) {
    return badRequest(
      "Invalid resize_mode. Use 'auto' or 'reject'."
    );
  }

  const totalUploadBytes = files.reduce(
    (total, file) => total + file.size,
    0
  );

  for (let i = 0; i < files.length; i++) {
    const file = files[i];

    if (file.size <= 0) {
      return badRequest(`Input image ${i + 1} is empty`);
    }

    if (file.size > MAX_IMAGE_FILE_BYTES) {
      return badRequest(
        `Input image ${i + 1} exceeds the 15 MiB file limit`,
        413,
        { code: "IMAGE_FILE_TOO_LARGE" }
      );
    }
  }

  if (totalUploadBytes > MAX_TOTAL_IMAGE_BYTES) {
    return badRequest(
      "Total uploaded image size exceeds 30 MiB",
      413,
      { code: "TOTAL_IMAGE_SIZE_EXCEEDED" }
    );
  }

  const inputImages = [];

  try {
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const originalBuffer = Buffer.from(
        await file.arrayBuffer()
      );

      if (originalBuffer.length === 0) {
        return badRequest(`Input image ${i + 1} is empty`);
      }

      // Inspect actual image metadata instead of trusting file.type.
      const metadata = await sharp(originalBuffer, {
        limitInputPixels: MAX_INPUT_PIXELS,
        failOn: "error",
      }).metadata();

      if (!SUPPORTED_FORMATS.has(metadata.format)) {
        return badRequest(
          `Input image ${i + 1} has unsupported format: ${metadata.format || "unknown"}`,
          415,
          { code: "UNSUPPORTED_IMAGE_FORMAT" }
        );
      }

      if (
        !Number.isInteger(metadata.width) ||
        !Number.isInteger(metadata.height)
      ) {
        return badRequest(
          `Cannot determine dimensions of input image ${i + 1}`
        );
      }

      if (metadata.pages && metadata.pages > 1) {
        return badRequest(
          `Animated or multi-page image ${i + 1} is not supported`
        );
      }

      const originalWidth = metadata.width;
      const originalHeight = metadata.height;

      const needsResize =
        originalWidth > MAX_IMAGE_DIMENSION ||
        originalHeight > MAX_IMAGE_DIMENSION;

      if (needsResize && resizeMode === "reject") {
        return badRequest(
          `Input image ${i + 1} is ${originalWidth}x${originalHeight}. Maximum permitted dimensions are ${MAX_IMAGE_DIMENSION}x${MAX_IMAGE_DIMENSION}. Choose auto resize or use another model.`,
          413,
          {
            code: "IMAGE_DIMENSIONS_EXCEEDED",
            image: {
              index: i,
              width: originalWidth,
              height: originalHeight,
              maxWidth: MAX_IMAGE_DIMENSION,
              maxHeight: MAX_IMAGE_DIMENSION,
            },
            availableResizeModes: ["auto", "reject"],
          }
        );
      }

      // Auto-rotate using EXIF, preserve aspect ratio,
      // never enlarge, and encode as lossless PNG.
      const {
        data: normalizedBuffer,
        info,
      } = await sharp(originalBuffer, {
        limitInputPixels: MAX_INPUT_PIXELS,
        failOn: "error",
      })
        .rotate()
        .resize({
          width: MAX_IMAGE_DIMENSION,
          height: MAX_IMAGE_DIMENSION,
          fit: "inside",
          withoutEnlargement: true,
        })
        .png({
          compressionLevel: 9,
        })
        .toBuffer({ resolveWithObject: true });

      if (
        info.width > MAX_IMAGE_DIMENSION ||
        info.height > MAX_IMAGE_DIMENSION
      ) {
        return badRequest(
          `Image ${i + 1} could not be resized to the supported dimensions`
        );
      }

      console.info(
        `[Image Edit] Image ${i + 1}: ` +
        `${originalWidth}x${originalHeight} -> ` +
        `${info.width}x${info.height}; ` +
        `resized=${needsResize}`
      );

      inputImages.push({
        data: `data:image/png;base64,${normalizedBuffer.toString("base64")}`,
        mimeType: "image/png",
        filename: `input-${i + 1}.png`,
        resized: needsResize,
        originalWidth,
        originalHeight,
        width: info.width,
        height: info.height,
      });
    }
  } catch (error) {
    console.error("[Image Edit] Image processing failed:", error);

    return badRequest(
      "Failed to decode or process an input image. Ensure it is a valid JPEG, PNG or WebP file."
    );
  }

  const body = {
    model,
    prompt,
    inputImages,
  };

  const optionalFields = [
    "size",
    "n",
    "quality",
    "style",
    "output_format",
    "response_format",
    "guidance",
    "seed",
    "steps",
    "num_steps",
  ];

  for (const key of optionalFields) {
    const value = form.get(key);

    if (typeof value === "string" && value !== "") {
      body[key] = value;
    }
  }

  const headers = new Headers(request.headers);

  headers.delete("content-length");
  headers.set("content-type", "application/json");

  const normalizedRequest = new Request(request.url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

  return await handleImageGeneration(normalizedRequest);
}
