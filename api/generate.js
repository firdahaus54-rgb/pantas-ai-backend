import OpenAI, { toFile } from "openai";
import formidable from "formidable";
import { readFile, unlink } from "node:fs/promises";
import { put, issueSignedToken, presignUrl } from "@vercel/blob";

export const config = {
  api: { bodyParser: false },
};

const ALLOWED_ORIGINS = new Set([
  "https://linchaexpress.org",
  "https://www.linchaexpress.org",
]);

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const ALLOWED_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

function setCors(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "86400");
}

function asArray(value) {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function field(fields, key, fallback = "") {
  const value = fields[key];
  return Array.isArray(value) ? String(value[0] ?? fallback) : String(value ?? fallback);
}

function parseForm(req) {
  const form = formidable({
    multiples: true,
    maxFiles: 8,
    maxFileSize: MAX_FILE_BYTES,
    maxTotalFileSize: MAX_TOTAL_BYTES,
    allowEmptyFiles: false,
    filter: ({ mimetype }) => ALLOWED_TYPES.has(mimetype || ""),
  });

  return new Promise((resolve, reject) => {
    form.parse(req, (error, fields, files) => {
      if (error) return reject(error);
      resolve({ fields, files });
    });
  });
}

async function loadImages(fileEntries) {
  const loaded = [];
  for (const file of fileEntries) {
    if (!file) continue;
    const type = file.mimetype || "";
    if (!ALLOWED_TYPES.has(type)) {
      throw new Error("Please upload JPG, PNG or WebP images only. iPhone HEIC photos must be converted first.");
    }
    if (file.size > MAX_FILE_BYTES) {
      throw new Error("Each photo must be 2 MB or smaller.");
    }
    loaded.push({
      name: file.originalFilename || "room-photo",
      type,
      buffer: await readFile(file.filepath),
      filepath: file.filepath,
    });
  }
  return loaded;
}

async function makeEdit(openai, referenceImages, prompt) {
  const imageFiles = await Promise.all(
    referenceImages.map((image) =>
      toFile(image.buffer, image.name, { type: image.type })
    )
  );

  const result = await openai.images.edit({
    model: process.env.OPENAI_IMAGE_MODEL || "gpt-image-2.5-sunburst",
    image: imageFiles,
    prompt,
    quality: "medium",
    size: "1024x1024",
  });

  const encoded = result.data?.[0]?.b64_json;
  if (!encoded) throw new Error("OpenAI did not return an image.");
  return Buffer.from(encoded, "base64");
}

async function savePrivateImage(buffer, pathname) {
  const blob = await put(pathname, buffer, {
    access: "private",
    addRandomSuffix: true,
    contentType: "image/png",
    cacheControlMaxAge: 60 * 60,
  });

  const validUntil = Date.now() + 30 * 60 * 1000;
  const token = await issueSignedToken({
    pathname: blob.pathname,
    operations: ["get"],
    validUntil,
  });
  const signed = await presignUrl(token, {
    pathname: blob.pathname,
    operation: "get",
    access: "private",
    validUntil,
  });

  return { url: signed.presignedUrl, pathname: blob.pathname };
}

export default async function handler(req, res) {
  setCors(req, res);

  if (req.method === "OPTIONS") return res.status(204).end();

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed." });
  }

  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    return res.status(403).json({ error: "This website is not allowed to use Pantas AI." });
  }

  if (!process.env.OPENAI_API_KEY) {
    return res.status(500).json({ error: "OPENAI_API_KEY is not configured in Vercel." });
  }

  const tempPaths = [];

  try {
    const { fields, files } = await parseForm(req);
    const currentFiles = asArray(files.current_images);
    const newFiles = asArray(files.new_images);

    if (!currentFiles.length || !newFiles.length) {
      return res.status(400).json({
        error: "Upload at least one current-room photo and one new-home photo to create all three visualisations.",
      });
    }

    const currentImages = await loadImages(currentFiles);
    const newImages = await loadImages(newFiles);
    tempPaths.push(...currentImages, ...newImages);
    
    if (currentImages.length + newImages.length > 8) {
      return res.status(400).json({ error: "Upload no more than 8 photos in total." });
    }

    const details = {
      mode: field(fields, "mode", "Residential move"),
      property: field(fields, "property", "HDB flat"),
      room: field(fields, "room", "Living room"),
      items: field(fields, "items", "Existing furniture"),
      dimensions: field(fields, "dimensions", "Not provided"),
      style: field(fields, "style", "Modern minimalist"),
      notes: field(fields, "notes", "No additional instructions"),
    };

    const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    const context = [
      "Property type: " + details.property,
      "Room: " + details.room,
      "Furniture/items: " + details.items,
      "Room dimensions: " + details.dimensions,
      "Preferred style: " + details.style,
      "Customer instructions: " + details.notes,
    ].join("\n");

    const tasks = [
      {
        type: "rearrangement",
        refs: currentImages,
        prompt: `Edit the supplied real room photograph into a photorealistic interior-design proposal. Keep the same room architecture, wall positions, windows, doors, flooring, ceiling, camera angle and perspective. Preserve the recognisable existing furniture and objects wherever possible, but rearrange the furniture to improve circulation, practical use of space and visual balance. Do not invent extra doors or windows. Do not make the room larger. Do not add text, labels, watermarks or a collage. ${context}`,
      },
      {
        type: "new_home",
        refs: [...newImages, ...currentImages],
        prompt: `Use the FIRST supplied image as the destination room and the following image(s) as references for the customer's actual furniture and belongings. Create a photorealistic proposal showing those recognisable furniture items placed naturally inside the destination room. Preserve the destination room's architecture, windows, doors, floor, walls, ceiling, camera angle and proportions. Do not redesign the building or enlarge the space. Do not add text, labels, watermarks or a collage. ${context}`,
      },
      {
        type: "before_after",
        refs: currentImages,
        prompt: `Create a clean, photorealistic two-panel BEFORE AND PROPOSED AFTER comparison using the supplied room photograph as the source. The left panel should faithfully reproduce the original room as closely as possible. The right panel should show the same room from the same viewpoint with the furniture rearranged for improved space planning. Keep architecture, dimensions, windows, doors and flooring consistent across both panels. Add only small unobtrusive headings "BEFORE" and "PROPOSED AFTER". Do not invent structural changes. ${context}`,
      },
    ];

    const generated = await Promise.all(
      tasks.map(async (task) => {
        const imageBuffer = await makeEdit(openai, task.refs, task.prompt);
        const saved = await savePrivateImage(
          imageBuffer,
          `pantas-ai/${task.type}/${Date.now()}.png`
        );
        return { type: task.type, url: saved.url };
      })
    );

    return res.status(200).json({
      success: true,
      images: generated,
      expiresInMinutes: 30,
      note: "AI visualisations are design concepts. Verify dimensions and site conditions before moving.",
    });
  } catch (error) {
    console.error("Pantas AI generation error:", error);
    const message = error?.message || "Image generation failed.";
    const status = /maxFileSize|maxTotalFileSize|too large/i.test(message) ? 413 : 500;
    return res.status(status).json({
      error: status === 413 ? "Your photos are too large. Use JPG, PNG or WebP files, no larger than 2 MB each." : message,
    });
  } finally {
    await Promise.all(
      tempPaths.map((file) => unlink(file.filepath).catch(() => {}))
    );
  }
}
