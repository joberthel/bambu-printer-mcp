import type { Duplex } from "node:stream";
/**
 * File tunnel (TLS, port 6000) to the printer's internal storage (eMMC), for printing without a USB stick.
 * Protocol taken from the fork owner's bambu-sprout project, which prints this way on a P2S.
 * Jobs stored here are referenced as brtc://emmc/<name>.
 */
export declare const INTERNAL_STORAGE_URL = "brtc://emmc/";
export type TunnelConnect = (host: string, timeoutMs: number) => Promise<Duplex>;
/** Uploads a print file to internal storage. The printer verifies the MD5 before it reports success. */
export declare function uploadToInternalStorage(host: string, token: string, name: string, data: Buffer, options?: {
    onProgress?: (sent: number, total: number) => void;
    signal?: AbortSignal;
    connect?: TunnelConnect;
    timeoutMs?: number;
}): Promise<void>;
/** Files on internal storage. The protocol offers name, path and size, but no checksum. */
export declare function listInternalStorage(host: string, token: string, options?: {
    connect?: TunnelConnect;
    timeoutMs?: number;
}): Promise<{
    name: string;
    path: string;
    size: number;
}[]>;
