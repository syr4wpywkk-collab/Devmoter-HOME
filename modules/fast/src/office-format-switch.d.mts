export type NormalizedOfficeFormat = "docx" | "pptx" | "pdf" | "excel" | "";

export interface FormatSwitchPlan {
  action: "keep" | "open" | "empty";
  targetDocId?: string;
  targetFormat: NormalizedOfficeFormat;
}

export function normalizeOfficeFormat(format?: string | null): NormalizedOfficeFormat;

export function isFormatMismatch(selectedFilter?: string | null, activeDocFormat?: string | null): boolean;

export function planFormatSwitch(params: {
  selectedFilter?: string | null;
  activeDoc?: { id: string; format?: string | null } | null;
  docs?: Array<{ id: string; format?: string | null }>;
}): FormatSwitchPlan;

export function getFormatAiDefault(format?: string | null): "docx" | "pptx" | "pdf" | "excel";
