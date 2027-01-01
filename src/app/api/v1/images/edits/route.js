import { handleImageGeneration } from "@/sse/handlers/imageGeneration.js";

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
    typeof value.name === "string"
  );
}

function badRequest(message) {
  return Response.json(
    {
      error: {
        message,
        type: "invalid_request_error",
      },
    },
    { status: 400 }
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

  if (!model) return badRequest("Missing model");
  if (!prompt) return badRequest("Missing prompt");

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
    return badRequest("Cloudflare FLUX.2 supports up to 4 reference images");
  }

  if (form.has("mask")) {
    return badRequest(
      "Mask-based editing is not supported by this FLUX.2 adapter yet"
    );
  }

  const inputImages = [];

  try {
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const mimeType = file.type || "image/png";

      if (!mimeType.startsWith("image/")) {
        return badRequest(`Input ${i + 1} is not an image`);
      }

      const buffer = Buffer.from(await file.arrayBuffer());
      const base64 = buffer.toString("base64");

      inputImages.push({
        data: `data:${mimeType};base64,${base64}`,
        mimeType,
        filename: file.name || `input-${i}.png`,
      });
    }
  } catch {
    return badRequest("Failed to read uploaded image data");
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

    if (value !== null && value !== "") {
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
