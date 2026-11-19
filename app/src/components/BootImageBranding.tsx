/**
 * Branding rows for one boot image - header, panel colours, background - shown under
 * that boot image in Boot Images (Craig, 2026-11-19: "Branding should be under (with)
 * its Boot image, not up top"). With no wimName it edits the set every boot image
 * inherits from. A boot image's row it has not set itself reads "inherited";
 * "Use default" drops its own value again.
 */
import { open } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useMemo, useState } from "react";

import { sidecar } from "../lib/ipc";
import type { PxeBootBrandingStatus, SidecarCommand } from "../lib/types";
import { toast } from "../state/toastStore";

const TITLE = "Boot Images";

function InheritedTag() {
  return (
    <span
      className="badge"
      style={{ color: "var(--text3)", borderColor: "var(--border)" }}
      title="Not set for this boot image - follows Default branding"
    >
      inherited
    </span>
  );
}

export function BootImageBranding({ wimName }: { wimName?: string }) {
  const params = useMemo(() => (wimName ? { wimName } : {}), [wimName]);
  const perWim = Boolean(wimName);
  const [branding, setBranding] = useState<PxeBootBrandingStatus | null>(null);
  const [title, setTitle] = useState("");
  const [accent, setAccent] = useState("");
  const [panel, setPanel] = useState("");

  const apply = useCallback((s: PxeBootBrandingStatus) => {
    setBranding(s);
    setTitle(s.deployTitle ?? "");
    setAccent(s.uiAccent ? `#${s.uiAccent}` : "");
    setPanel(s.uiPanel ? `#${s.uiPanel}` : "");
  }, []);

  useEffect(() => {
    let alive = true;
    void sidecar
      .invoke<PxeBootBrandingStatus>("GetPxeBootBrandingStatus", params)
      .then((s) => alive && apply(s))
      .catch(() => {
        /* the rows stay empty - the boot image still boots */
      });
    return () => {
      alive = false;
    };
  }, [apply, params]);

  const call = useCallback(
    async (cmd: SidecarCommand, extra: Record<string, unknown>, done?: string) => {
      try {
        apply(await sidecar.invoke<PxeBootBrandingStatus>(cmd, { ...extra, ...params }));
        if (done) toast.success(TITLE, done);
      } catch (e) {
        toast.error(TITLE, e instanceof Error ? e.message : String(e));
      }
    },
    [apply, params],
  );

  const pickBackground = useCallback(async () => {
    const picked = await open({
      multiple: false,
      filters: [{ name: "Picture", extensions: ["jpg", "jpeg", "png", "bmp"] }],
    });
    if (!picked || Array.isArray(picked)) return;
    await call("SetPxeBootBrandingImage", { sourcePath: picked }, "Background set - it applies on the next boot.");
  }, [call]);

  const own = branding?.overrides;
  const bg = branding?.winpeBackground;
  const hasColours = Boolean(branding?.uiAccent || branding?.uiPanel);
  const saveColours = () => void call("SetPxeBootDeployUiColors", { accent: accent.replace(/^#/, ""), panel: panel.replace(/^#/, "") });

  return (
    <div className="netboot-fields">
      <span className="netboot-label">Header</span>
      <span className="flex items-center gap-2">
        <input
          className="input-box h-[26px] min-w-0 flex-1 text-[12px]"
          placeholder={perWim ? "Blank follows Default branding" : "Blank uses the product name"}
          value={title}
          maxLength={60}
          spellCheck={false}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={() => {
            if ((branding?.deployTitle ?? "") !== title) void call("SetPxeBootDeployUiTitle", { title });
          }}
        />
        {perWim && !own?.title ? <InheritedTag /> : null}
      </span>

      <span className="netboot-label">Colours</span>
      <span className="flex items-center gap-2 text-[11px]" style={{ color: "var(--text2)" }}>
        <label className="flex items-center gap-1" title="Highlight for the running stage and title rule">
          Accent
          <input
            type="color"
            value={accent || "#4FC3F7"}
            onChange={(e) => setAccent(e.target.value)}
            onBlur={saveColours}
            style={{ width: 30, height: 20, padding: 0, border: "1px solid var(--border)", background: "transparent" }}
          />
        </label>
        <label className="flex items-center gap-1" title="Background of the status panel window">
          Panel
          <input
            type="color"
            value={panel || "#101626"}
            onChange={(e) => setPanel(e.target.value)}
            onBlur={saveColours}
            style={{ width: 30, height: 20, padding: 0, border: "1px solid var(--border)", background: "transparent" }}
          />
        </label>
        {perWim && !own?.colors ? <InheritedTag /> : null}
        {(perWim ? own?.colors : hasColours) ? (
          <button className="btn ml-auto py-0.5 text-[10px]" type="button" onClick={() => void call("SetPxeBootDeployUiColors", { accent: "", panel: "" })}>
            {perWim ? "Use default" : "Built-in"}
          </button>
        ) : null}
      </span>

      <span className="netboot-label">Background</span>
      <span className="flex items-center gap-2 text-[11px]" style={{ color: "var(--text2)" }}>
        <span className="truncate">
          {bg?.custom
            ? `Custom (${Math.max(1, Math.round((bg.sizeBytes ?? 0) / 1024))} KB)`
            : bg?.present
              ? "Default picture"
              : "None"}
        </span>
        {perWim && !own?.background ? <InheritedTag /> : null}
        <button className="btn ml-auto py-0.5 text-[10px]" type="button" onClick={() => void pickBackground()}>
          {perWim && !own?.background ? "Set..." : "Replace..."}
        </button>
        {(perWim ? own?.background : bg?.custom) ? (
          <button
            className="btn py-0.5 text-[10px]"
            type="button"
            onClick={() =>
              void call(
                "ClearPxeBootBrandingImage",
                {},
                perWim ? "Background follows Default branding again." : "Background reset to the default picture.",
              )
            }
          >
            {perWim ? "Use default" : "Default picture"}
          </button>
        ) : null}
      </span>
    </div>
  );
}
