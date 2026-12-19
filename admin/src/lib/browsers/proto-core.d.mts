export declare const PROTO: number;
export declare const MIN_PROTO: number;
export declare const TOO_OLD: 4426;
export declare const CLOSE_REASON_BYTES: 123;
export type LinkInfo = {
  userAgent?: string;
  platform?: string;
  version?: string;
  os?: string;
  hostname?: string;
  user?: string;
  proto?: number;
};
export type Protocol = { proto: number; minProto: number };
export type ProtoNotice = { level: "outdated" | "older"; title: string; text: string };
export declare function protoOf(msg: unknown): number;
export declare function minProtoOf(env: Record<string, string | undefined> | undefined): number;
export declare function linkInfo(msg: unknown): LinkInfo & { proto: number };
export declare function protocolFields(minProto: number): Protocol;
export declare function tooOld(
  kind: string,
  proto: number,
  minProto: number,
): { code: 4426; reason: string; frame: { code: 4426; proto: number; minProto: number } } | null;
export declare function versionLine(kind: string, version: unknown, proto: unknown): string;
export declare function protoNotice(kind: string, version: unknown, proto: unknown, protocol: Protocol | null | undefined): ProtoNotice | null;
