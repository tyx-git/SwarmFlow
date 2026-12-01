/**
 * turn 输入的附件处理：`@file` 引用展开。
 *
 * 会话侧状态通过 {@link AttachmentContext} 注入，本模块不持有任何状态；
 * 图片序号由调用方（Session）维护，保证同一会话内文件名不冲突。
 */

import { resolve } from "node:path";

import { processFileAttachments } from "../attachments/index.js";
import { parseReferences } from "../attachments/index.js";
import { hasFiles as fileAttachHasFiles, hasImages as fileAttachHasImages } from "../attachments/index.js";
import { SafePathError, safePath } from "../security/index.js";

/** 附件处理所需的会话侧状态。 */
export interface AttachmentContext {
  projectRoot: string;
  sessionDir(): string | undefined;
  artifactsDir(): string | undefined;
  supportsMultimodal(): boolean;
  /** 取下一个图片序号（从 1 开始，由调用方自增）。 */
  nextImageNumber(): number;
}

/** 展开 `@file` 引用：多模态模型走分块内容，其余走文本拼接。 */
export async function processAttachments(
  ctx: AttachmentContext,
  userInput: string,
): Promise<string | Array<Record<string, unknown>>> {
  const supportsMultimodal = ctx.supportsMultimodal();
  const [, refs] = parseReferences(userInput);
  const explicitAttachmentRoots = new Set<string>();
  for (const raw of refs) {
    if (!raw || typeof raw !== "string") continue;
    try {
      safePath({
        baseDir: ctx.projectRoot,
        requestedPath: raw,
        cwd: ctx.projectRoot,
        accessKind: "attach",
        allowCreate: true,
      });
    } catch (e) {
      if (!(e instanceof SafePathError)) continue;
      if (e.code !== "PATH_OUTSIDE_SCOPE" && e.code !== "PATH_SYMLINK_ESCAPES_SCOPE") continue;
      const lexicalTarget = e.details.resolvedPath || resolve(ctx.projectRoot, raw);
      explicitAttachmentRoots.add(resolve(lexicalTarget));
    }
  }
  const externalRoots = [...explicitAttachmentRoots];
  const attachmentArtifactsDir = ctx.artifactsDir();
  try {
    const result = await processFileAttachments(
      userInput,
      undefined,
      supportsMultimodal,
      ctx.projectRoot,
      externalRoots,
      attachmentArtifactsDir,
    );

    if (!fileAttachHasFiles(result)) return userInput;

    if (fileAttachHasImages(result) && supportsMultimodal) {
      const contentParts: Array<Record<string, unknown>> = [];
      const cleaned = result.cleanedText.trim();
      if (cleaned) {
        contentParts.push({ type: "text", text: cleaned });
      }
      for (const f of result.files) {
        if (f.isImage && f.imageData) {
          contentParts.push({
            type: "image",
            media_type: f.imageMediaType,
            data: f.imageData,
          });
        }
      }
      if (result.contextStr) {
        contentParts.push({ type: "text", text: result.contextStr });
      }
      return contentParts;
    }

    let userContent = result.cleanedText;
    if (result.contextStr) {
      userContent += "\n\n" + result.contextStr;
    }
    return userContent;
  } catch (e) {
    console.warn(
      `File attachment processing failed; continuing without attachments: ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
    return userInput;
  }
}
