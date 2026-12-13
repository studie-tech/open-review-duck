import { ImageResponse } from "next/og";

import { BRAND_IMAGE_COLORS, BRAND_MARK_DATA_URL } from "~/lib/brand-image";

export const dynamic = "force-static";

const size = { width: 180, height: 180 };

/** Renders the opaque home-screen icon iOS requires instead of an SVG. */
export function GET() {
  return new ImageResponse(
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: "100%",
        height: "100%",
        background: BRAND_IMAGE_COLORS.background,
      }}
    >
      {/* biome-ignore lint/performance/noImgElement: ImageResponse renders plain elements, not next/image. */}
      <img src={BRAND_MARK_DATA_URL} width={136} height={136} alt="" />
    </div>,
    size,
  );
}
