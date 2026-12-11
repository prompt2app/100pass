// p2a-feedback.js 的类型声明（JS 文件由 scripts/sync.sh 从 feedback-sdk 复制，不手改）。

export interface P2AOpenOptions {
  app: string;
  version: string;
  platform?: string;
  os?: string;
  lang?: string;
  contact?: string;
  theme?: "auto" | "light" | "dark";
  endpoint?: string | string[];
  timeout?: number;
  extra?: Record<string, unknown>;
  onSuccess?: (res: { id?: string; [k: string]: unknown }) => void;
  onClose?: () => void;
}

declare const P2AFeedback: {
  open(options: P2AOpenOptions): { close: () => void };
  send(payload: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
  prepareImage(blob: Blob): Promise<string>;
  detectPlatform(): string;
  normalizeLang(value: unknown): "zh" | "en" | "ja";
  readonly VERSION: string;
  readonly ENDPOINTS: readonly string[];
};

export default P2AFeedback;
