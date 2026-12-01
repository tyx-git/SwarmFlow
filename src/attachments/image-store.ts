/** 图片的会话目录存取；由调用方提供目录和序号。 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { safePath } from "../security/index.js";
import { PERSISTED_IMAGES_DIR } from "../env.js";

/** 图片存取所需的目录与编号能力。 */
export interface ImageStoreContext {
  sessionDir(): string | undefined;
  nextImageNumber(): number;
}

/**
 * 从多模态内容中取出图片块，落盘到 <sessionDir>/images/，
 * 并在日志里替换为 image_ref 块。
 * 无图片或会话目录不可用时原样返回。
 */
export function extractAndSaveImages(
  ctx: ImageStoreContext,
  content: string | Array<Record<string, unknown>>,
): string | Array<Record<string, unknown>> {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content;

  let hasImage = false;
  for (const block of content) {
    if (block["type"] === "image" && block["data"]) {
      hasImage = true;
      break;
    }
  }
  if (!hasImage) return content;

  const sessionDir = ctx.sessionDir();
  if (!sessionDir) return content; // 没有会话目录，无法落盘

  const imagesDir = join(sessionDir, PERSISTED_IMAGES_DIR);
  try {
    mkdirSync(imagesDir, { recursive: true });
  } catch {
    return content; // 无法创建 images 目录，保持内联
  }

  return content.map((block) => {
    if (block["type"] !== "image" || !block["data"]) return block;

    const mediaType = typeof block["media_type"] === "string" ? block["media_type"] : "image/png";
    const extensionByMediaType: Record<string, string> = {
      "image/png": "png",
      "image/jpeg": "jpg",
      "image/gif": "gif",
      "image/webp": "webp",
      "image/bmp": "bmp",
    };
    const ext = extensionByMediaType[mediaType.toLowerCase()];
    if (!ext) return block;
    let filename = "";
    let filePath = "";
    do {
      const n = ctx.nextImageNumber();
      filename = `img-${String(n).padStart(3, "0")}.${ext}`;
      filePath = join(imagesDir, filename);
    } while (existsSync(filePath));

    try {
      writeFileSync(filePath, Buffer.from(block["data"] as string, "base64"));
    } catch {
      return block; // 写入失败，保持内联
    }

    return {
      type: "image_ref",
      path: `images/${filename}`,
      media_type: mediaType,
    };
  });
}

/**
 * 把 image_ref 路径解析为 base64 数据，供 API 使用。
 * projectToApiMessages 借此从文件还原图片数据。
 */
export function resolveImageRef(
  sessionDir: string | undefined,
  refPath: string,
): { data: string; media_type: string } | null {
  if (!sessionDir || typeof refPath !== "string") return null;
  const parts = refPath.split(/[\\/]/);
  if (parts.length !== 2 || parts[0] !== PERSISTED_IMAGES_DIR || !parts[1] || parts[1] === "." || parts[1] === "..") {
    return null;
  }
  const imagesDir = join(sessionDir, PERSISTED_IMAGES_DIR);
  try {
    const checked = safePath({
      baseDir: imagesDir,
      requestedPath: resolve(sessionDir, refPath),
      cwd: imagesDir,
      mustExist: true,
      expectFile: true,
      accessKind: "read",
    });
    const data = readFileSync(checked.safePath!);
    const ext = parts[1].split(".").pop() || "png";
    const mediaTypeMap: Record<string, string> = {
      png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
      gif: "image/gif", webp: "image/webp", bmp: "image/bmp",
    };
    return {
      data: data.toString("base64"),
      media_type: mediaTypeMap[ext] || "image/png",
    };
  } catch {
    return null;
  }
}

