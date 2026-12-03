import type { WireOrchestrationV2DynamicToolTurnItem } from "@hobotnica/contracts/cockpitWireTypes";
import {
  isHobotnicaMcpToolName,
  parseMcpToolInput,
  resolveHobotnicaMcpToolLabel,
} from "@hobotnica/shared/hobotnicaMcpToolPresentation";

import { relativizePath } from "./commandRowShared.tsx";

function extractTargetArgDetail(input: unknown, projectRoot?: string | null): string | null {
  const record = parseMcpToolInput(input);
  if (record === undefined) return null;

  const pickString = (key: string): string | null => {
    const value = record[key];
    if (typeof value !== "string") return null;
    const trimmed = value.trim().replace(/\s+/gu, " ");
    return trimmed.length > 0 ? trimmed : null;
  };

  const rawPath = pickString("path") ?? pickString("Path") ?? pickString("file_path");
  if (rawPath !== null) {
    const rel = relativizePath(rawPath, projectRoot);
    return rel.length > 64 ? `…${rel.slice(-63)}` : rel;
  }
  const query = pickString("query");
  if (query !== null) {
    return query.length > 56 ? `${query.slice(0, 55)}…` : query;
  }
  const url = pickString("url");
  if (url !== null) {
    try {
      const parsed = new URL(url);
      const compact = `${parsed.hostname.replace(/^www\./u, "")}${parsed.pathname === "/" ? "" : parsed.pathname}`;
      return compact.length > 56 ? `${compact.slice(0, 55)}…` : compact;
    } catch {
      return url.length > 56 ? `${url.slice(0, 55)}…` : url;
    }
  }
  const title = pickString("title");
  if (title !== null) {
    return title.length > 56 ? `${title.slice(0, 55)}…` : title;
  }
  return null;
}

export function resolveDynamicToolDisplayLabel(
  item: WireOrchestrationV2DynamicToolTurnItem,
  options?: {
    readonly showRawToolName?: boolean | undefined;
    readonly includeInputDetail?: boolean | undefined;
    readonly projectRoot?: string | null | undefined;
  },
): string {
  if (options?.showRawToolName) return item.title || item.toolName || "Tool";

  const trimmedTitle = item.title?.trim() ?? "";
  const trimmedToolName = item.toolName?.trim() ?? "";

  const appendDetail = (baseLabel: string): string => {
    const detail = extractTargetArgDetail(item.input, options?.projectRoot);
    if (detail === null) return baseLabel;
    if (baseLabel.toLowerCase().includes(detail.toLowerCase())) return baseLabel;
    return `${baseLabel} · ${detail}`;
  };

  if (trimmedTitle.length > 0 && !isHobotnicaMcpToolName(trimmedTitle)) {
    return appendDetail(trimmedTitle);
  }

  const resolvedMcp = resolveHobotnicaMcpToolLabel(
    trimmedToolName || trimmedTitle,
    item.input,
    item.status,
  );
  if (resolvedMcp !== null) {
    const targetDetail = extractTargetArgDetail(item.input, options?.projectRoot);
    if (targetDetail !== null && !resolvedMcp.toLowerCase().includes(targetDetail.toLowerCase())) {
      return `${resolvedMcp} · ${targetDetail}`;
    }
    if (options?.includeInputDetail) {
      const inputRecord = parseMcpToolInput(item.input);
      const detailRole = typeof inputRecord?.role === "string" ? inputRecord.role.trim() : "";
      if (detailRole.length > 0) return `${resolvedMcp} · ${detailRole}`;
    }
    return resolvedMcp;
  }

  return appendDetail(trimmedTitle || trimmedToolName || "Tool");
}
