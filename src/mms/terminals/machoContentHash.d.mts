/** SHA-256 of a 64-bit Mach-O file with its code signature left out; signing does not change it. */
export function machoContentSha256(bytes: Uint8Array): string
