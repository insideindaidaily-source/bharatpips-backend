import fs from "fs";
import path from "path";
import { BP_DESIGN_TOKENS } from "./foundation.ts";

export interface BrandLogoRenderSpec {
  src: string;
  alt: "BharatPips";
  isOwnerAsset: boolean;
  needsPlaceholderWarning: boolean;
  slots: readonly ["navbar", "favicon_pwa", "login_brand", "email_header"];
}

export function resolveBrandLogoSpec(publicDir: string = path.resolve(process.cwd(), "public")): BrandLogoRenderSpec {
  const ownerLogoPath = path.join(publicDir, "logo.png");
  const hasOwnerLogo = fs.existsSync(ownerLogoPath);
  return {
    src: hasOwnerLogo ? BP_DESIGN_TOKENS.brandLogoSrc : "/logo-placeholder.svg",
    alt: BP_DESIGN_TOKENS.brandLogoAlt,
    isOwnerAsset: hasOwnerLogo,
    needsPlaceholderWarning: !hasOwnerLogo,
    slots: ["navbar", "favicon_pwa", "login_brand", "email_header"],
  };
}