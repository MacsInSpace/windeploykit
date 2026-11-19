import { open } from "@tauri-apps/plugin-dialog";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";

import { ConfirmModal } from "../components/ConfirmModal";
import { DataTable, type DataTableColumn } from "../components/DataTable";
import type { MaybeInfoTipRow } from "../components/InfoTip";
import { VaultEditorOverlay } from "../components/VaultEditorOverlay";
import { isPxeBootServiceRestartBlocked, isPxeBootServiceStartAck } from "../lib/types";
import { InfrastructureCredentialsOverlay } from "../components/InfrastructureCredentialsOverlay";
import { PanelShell } from "../components/PanelShell";
import { SEP } from "../components/ContextMenu";
import { useConsoleActions, type ConsoleNodeActions } from "../state/consoleActions";
import { SessionDot } from "../components/SessionDot";
import { onSidecarEvent, sidecar } from "../lib/ipc";
import {
  applyPxeBootLibraryToCache,
  patchPxeBootPanelData,
  patchPxeBootPanelStatus,
  PXE_BOOT_CONFIG_CACHE_KEY,
  setPxeBootPanelData,
} from "../lib/pxeBootPanelCache";
import { revalidate as revalidateQueryKey } from "../lib/queryCache";
import { useCachedQuery } from "../lib/useCachedQuery";
import type {
  Aria2PluginConfig,
  PxeBootHttpAccessResponse,
  ImportPxeBootWimResult,
  ListPxeBootIsoWimsResult,
  PxeBootImagingClient,
  PxeBootImagingClientLogResponse,
  PxeBootImagingClientsResponse,
  PxeBootIsoWimEntry,
  PxeBootLogTailResponse,
  PxeBootNetworkAdapter,
  PxeBootPluginConfigResponse,
  PxeBootPluginStatus,
  PxeBootBrandingStatus,
  PxeBootInstallImageEntry,
  PxeBootLinuxNetbootEntry,
  PxeBootLinuxNetbootResponse,
  PxeBootTaskSequence,
  PxeBootTaskSequenceStep,
  PxeBootTaskSequencesPayload,
  PxeBootTsScriptResponse,
  TaskSequenceLibraryEntry,
  TaskSequenceLibraryLists,
  VaultSecretsResponse,
  VaultSecretSummary,
  PxeBootServiceStartResult,
  PxeBootJobFinishedEvent,
  PxeBootWimEntry,
  PxeBootWimLibraryResponse,
  SessionState,
  SetPxeBootPluginConfigParams,
  StartPxeBootServicesParams,
  StopPxeBootServicesParams,
  RestartPxeBootServicesParams,
  PxeBootServiceRestartBlocked,
  PxeBootServiceRestartResult,
} from "../lib/types";
import { getImageLibraryRoot } from "../lib/imageLibrary";
import { getConfiguredDownloadBaseDir } from "../lib/downloadPath";
import { updateDeploymentShare } from "../lib/deploymentShare";
import { toast } from "../state/toastStore";

const PLUGIN_TITLE = "Netboot";
const BOOT_FILE_NAME = "x86_64-sb/shimx64.efi";
const MENU_REBUILD_MESSAGE = "Rebuilding PXE menus...";
/** Keep overlay visible long enough to read; fast default-only regen can finish in <100ms. */
const MENU_REBUILD_MIN_MS = 1500;
const MENU_REBUILD_PAINT_MS = 80;
const TS_FIELD_LABELS: Record<string, string> = {
  computerName: "Computer name",
  network: "Networking",
  joinDomain: "Join domain",
  joinCredential: "Join credentials",
  machineOu: "Machine OU",
  productKey: "Product key",
  registeredOrg: "Registered org",
  registeredOwner: "Registered owner",
  userLocale: "Region / formats",
  inputLocale: "Keyboard",
  timeZone: "Time zone",
  ipCidr: "IP address (CIDR)",
  gateway: "Gateway",
  dns1: "DNS",
};
/** Canonical editor order (Craig, 2026-08-20): networking block reads IP ->
 * Gateway -> DNS; dns2/dns3 fold into the dns1 row's add/remove list. */
const TS_FIELD_ORDER = [
  "computerName",
  "network",
  "ipCidr",
  "gateway",
  "dns1",
  "joinDomain",
  "joinCredential",
  "machineOu",
  "productKey",
  "registeredOrg",
  "registeredOwner",
  "userLocale",
  "inputLocale",
  "timeZone",
];
/** Debian sequences compile to a preseed, so they answer entirely different
 * questions. Nothing here overlaps with the Windows set on purpose: a field that
 * means one thing under unattend and another under d-i is worse than two fields. */
const TS_DEBIAN_FIELD_LABELS: Record<string, string> = {
  linuxInstaller: "Linux installer",
  hostname: "Hostname",
  domain: "Domain",
  locale: "Locale",
  keymap: "Keyboard",
  timezone: "Time zone",
  userSource: "First user",
  userVaultSecret: "Vault credential",
  username: "User name",
  userFullName: "Full name",
  userPassword: "Password",
  userPasswordCrypted: "Password hash (crypt)",
  disk: "Target disk(s)",
  partitionRecipe: "Partitioning",
  packages: "Extra packages",
  runScriptFile: "First-boot script",
  runScriptUrl: "Script URL",
  storageLayout: "Storage layout",
  sshServer: "OpenSSH server",
};
const TS_DEBIAN_FIELD_ORDER = [
  "linuxInstaller",
  "hostname",
  "domain",
  "locale",
  "keymap",
  "timezone",
  "userSource",
  "userVaultSecret",
  "username",
  "userFullName",
  "userPassword",
  "disk",
  "partitionRecipe",
  "packages",
  "runScriptFile",
  "runScriptUrl",
];
const TS_DEBIAN_DEFAULT_FIELDS: Record<string, string> = {
  linuxInstaller: "",
  hostname: "debian",
  domain: "local",
  locale: "en_AU.UTF-8",
  keymap: "us",
  timezone: "Australia/Melbourne",
  userSource: "manual",
  userVaultSecret: "",
  username: "localadmin",
  userFullName: "Local Administrator",
  userPassword: "",
  userPasswordCrypted: "",
  disk: "/dev/nvme0n1 /dev/sda /dev/mmcblk0",
  partitionRecipe: "atomic",
  packages: "",
  runScriptFile: "",
  runScriptUrl: "",
};
const TS_UBUNTU_DEFAULT_FIELDS: Record<string, string> = {
  ...TS_DEBIAN_DEFAULT_FIELDS,
  hostname: "ubuntu",
  storageLayout: "direct",
  sshServer: "1",
};
/** Dropdown choices for the Debian fields that have a right answer set. Free text here
 * was where the mistakes came from (Craig, 2026-09-06): a typo in a locale or a recipe
 * name only shows up as an installer stuck on a question. A value saved before these
 * lists existed still shows - the select carries it as an extra option. */
const TS_DEBIAN_FIELD_OPTIONS: Record<string, { value: string; label: string }[]> = {
  locale: [
    ["en_AU.UTF-8", "English (Australia)"],
    ["en_NZ.UTF-8", "English (New Zealand)"],
    ["en_GB.UTF-8", "English (United Kingdom)"],
    ["en_US.UTF-8", "English (United States)"],
    ["en_CA.UTF-8", "English (Canada)"],
    ["en_IE.UTF-8", "English (Ireland)"],
    ["de_DE.UTF-8", "German"],
    ["fr_FR.UTF-8", "French"],
    ["es_ES.UTF-8", "Spanish"],
    ["it_IT.UTF-8", "Italian"],
    ["nl_NL.UTF-8", "Dutch"],
    ["pt_BR.UTF-8", "Portuguese (Brazil)"],
    ["sv_SE.UTF-8", "Swedish"],
    ["ja_JP.UTF-8", "Japanese"],
    ["zh_CN.UTF-8", "Chinese (Simplified)"],
  ].map(([value, label]) => ({ value, label: `${label} - ${value}` })),
  keymap: [
    ["us", "US"],
    ["gb", "UK"],
    ["de", "German"],
    ["fr", "French"],
    ["es", "Spanish"],
    ["it", "Italian"],
    ["nl", "Dutch"],
    ["br", "Portuguese (Brazil)"],
    ["pt", "Portuguese"],
    ["se", "Swedish"],
    ["dk", "Danish"],
    ["no", "Norwegian"],
    ["fi", "Finnish"],
    ["ch", "Swiss"],
    ["jp", "Japanese"],
    ["latam", "Latin American"],
    ["dvorak", "Dvorak"],
  ].map(([value, label]) => ({ value, label: `${label} - ${value}` })),
  timezone: [
    "Australia/Melbourne",
    "Australia/Sydney",
    "Australia/Brisbane",
    "Australia/Adelaide",
    "Australia/Perth",
    "Australia/Hobart",
    "Australia/Darwin",
    "Pacific/Auckland",
    "Asia/Singapore",
    "Asia/Hong_Kong",
    "Asia/Tokyo",
    "Asia/Kolkata",
    "Europe/London",
    "Europe/Dublin",
    "Europe/Paris",
    "Europe/Berlin",
    "Europe/Amsterdam",
    "Europe/Madrid",
    "Europe/Rome",
    "Europe/Stockholm",
    "America/New_York",
    "America/Chicago",
    "America/Denver",
    "America/Los_Angeles",
    "America/Toronto",
    "America/Vancouver",
    "America/Sao_Paulo",
    "UTC",
  ].map((value) => ({ value, label: value })),
  storageLayout: [
    { value: "direct", label: "Whole disk, plain partitions (direct)" },
    { value: "lvm", label: "Whole disk with LVM (lvm)" },
  ],
  sshServer: [
    { value: "1", label: "Install OpenSSH server" },
    { value: "0", label: "No SSH server" },
  ],
  userSource: [
    { value: "manual", label: "Typed here" },
    { value: "vault", label: "From the vault - user, full name and password from a stored credential" },
  ],
  partitionRecipe: [
    { value: "atomic", label: "All files in one partition (atomic) - needs about 10 GB" },
    { value: "home", label: "Separate /home (home)" },
    { value: "multi", label: "Separate /home, /var, /tmp (multi)" },
    { value: "server", label: "Server layout (server)" },
    { value: "small_disk", label: "Small disk, under 10 GB (small_disk)" },
  ],
  disk: [
    { value: "/dev/nvme0n1 /dev/sda /dev/mmcblk0", label: "First of NVMe, SATA, eMMC - typical laptop or desktop" },
    { value: "/dev/nvme0n1", label: "NVMe (/dev/nvme0n1)" },
    { value: "/dev/sda", label: "SATA or SCSI (/dev/sda)" },
    { value: "/dev/vda", label: "virtio disk - KVM, Proxmox, QEMU (/dev/vda)" },
    { value: "/dev/mmcblk0", label: "eMMC (/dev/mmcblk0)" },
  ],
};
/** Known extra packages for the Linux "Extra packages" field. Names are checked
 * against both Debian 12/13 and Ubuntu 22.04/24.04 archives; a row with `platforms`
 * only shows for those. A value may carry several names (one pick, one purpose). */
const TS_LINUX_PACKAGE_PICKS: { group: string; value: string; label: string; platforms?: string[] }[] = [
  { group: "Admin basics", value: "curl wget ca-certificates", label: "curl, wget, ca-certificates" },
  { group: "Admin basics", value: "vim", label: "vim" },
  { group: "Admin basics", value: "nano", label: "nano" },
  { group: "Admin basics", value: "htop", label: "htop" },
  { group: "Admin basics", value: "tmux", label: "tmux" },
  { group: "Admin basics", value: "git", label: "git" },
  { group: "Admin basics", value: "rsync", label: "rsync" },
  { group: "Admin basics", value: "unzip zip", label: "unzip, zip" },
  { group: "Admin basics", value: "jq", label: "jq" },
  { group: "Admin basics", value: "sudo", label: "sudo" },
  { group: "Admin basics", value: "openssh-server", label: "openssh-server (SSH access)", platforms: ["debian"] },
  { group: "Admin basics", value: "unattended-upgrades", label: "unattended-upgrades (automatic security updates)" },
  { group: "Network", value: "net-tools", label: "net-tools (ifconfig, netstat)" },
  { group: "Network", value: "bind9-dnsutils", label: "bind9-dnsutils (dig, nslookup)" },
  { group: "Network", value: "tcpdump", label: "tcpdump" },
  { group: "Network", value: "chrony", label: "chrony (NTP time sync)" },
  { group: "Network", value: "ufw", label: "ufw (firewall)" },
  { group: "Network", value: "fail2ban", label: "fail2ban" },
  { group: "Virtual machine guest", value: "open-vm-tools", label: "open-vm-tools (VMware)" },
  { group: "Virtual machine guest", value: "qemu-guest-agent", label: "qemu-guest-agent (QEMU, Proxmox, UTM)" },
  { group: "Virtual machine guest", value: "hyperv-daemons", label: "hyperv-daemons (Hyper-V)", platforms: ["debian"] },
  { group: "Virtual machine guest", value: "linux-cloud-tools-virtual", label: "linux-cloud-tools-virtual (Hyper-V)", platforms: ["ubuntu"] },
  { group: "Storage and file sharing", value: "nfs-common", label: "nfs-common (NFS client)" },
  { group: "Storage and file sharing", value: "cifs-utils", label: "cifs-utils (SMB / Windows shares)" },
  { group: "Storage and file sharing", value: "samba", label: "samba (file server)" },
  { group: "Directory and identity", value: "realmd sssd sssd-tools adcli libnss-sss libpam-sss packagekit", label: "Active Directory join tools (realmd, sssd, adcli)" },
  { group: "Services and languages", value: "docker.io", label: "docker.io (Docker engine)" },
  { group: "Services and languages", value: "podman", label: "podman" },
  { group: "Services and languages", value: "nginx", label: "nginx" },
  { group: "Services and languages", value: "apache2", label: "apache2" },
  { group: "Services and languages", value: "mariadb-server", label: "mariadb-server" },
  { group: "Services and languages", value: "postgresql", label: "postgresql" },
  { group: "Services and languages", value: "cockpit", label: "cockpit (web admin console)" },
  { group: "Services and languages", value: "python3 python3-pip python3-venv", label: "Python 3 with pip and venv" },
  { group: "Services and languages", value: "build-essential", label: "build-essential (gcc, make)" },
  { group: "Desktop (large downloads)", value: "task-gnome-desktop", label: "GNOME desktop (task-gnome-desktop)", platforms: ["debian"] },
  { group: "Desktop (large downloads)", value: "task-xfce-desktop", label: "Xfce desktop (task-xfce-desktop)", platforms: ["debian"] },
  { group: "Desktop (large downloads)", value: "task-kde-desktop", label: "KDE Plasma desktop (task-kde-desktop)", platforms: ["debian"] },
  { group: "Desktop (large downloads)", value: "ubuntu-desktop-minimal", label: "Ubuntu desktop, minimal (ubuntu-desktop-minimal)", platforms: ["ubuntu"] },
  { group: "Desktop (large downloads)", value: "ubuntu-desktop", label: "Ubuntu desktop, full (ubuntu-desktop)", platforms: ["ubuntu"] },
  { group: "Desktop (large downloads)", value: "xrdp", label: "xrdp (RDP into the desktop)" },
];
const TS_PLATFORM_LABELS: Record<string, string> = {
  windows: "Windows",
  debian: "Debian",
  ubuntu: "Ubuntu",
};
/** A sequence's platform, defaulting to windows for anything saved before the
 * field existed. */
function tsPlatform(seq: { platform?: string }): string {
  return seq.platform === "debian" || seq.platform === "ubuntu" ? seq.platform : "windows";
}
/** Every Linux platform shares the editor shape (no Windows sections, Command-only
 * first-boot steps, the Linux field set); the field lists differ per platform. */
function tsIsLinux(seq: { platform?: string }): boolean {
  return tsPlatform(seq) !== "windows";
}
/** Ubuntu's Subiquity has a storage layout and an SSH switch where d-i has a partman
 * recipe; everything else is the same question set. */
const TS_DEBIAN_ONLY_FIELDS = ["partitionRecipe"];
const TS_UBUNTU_ONLY_FIELDS = ["storageLayout", "sshServer"];
function tsFieldOrder(platform: string): string[] {
  if (platform === "windows") return TS_FIELD_ORDER;
  if (platform === "ubuntu") {
    const order = TS_DEBIAN_FIELD_ORDER.filter((k) => !TS_DEBIAN_ONLY_FIELDS.includes(k));
    const at = order.indexOf("disk") + 1;
    return [...order.slice(0, at), ...TS_UBUNTU_ONLY_FIELDS, ...order.slice(at)];
  }
  return TS_DEBIAN_FIELD_ORDER.filter((k) => !TS_UBUNTU_ONLY_FIELDS.includes(k));
}
function tsFieldLabel(platform: string, key: string): string {
  const table = platform === "windows" ? TS_FIELD_LABELS : TS_DEBIAN_FIELD_LABELS;
  return table[key] ?? key;
}
function tsDefaultFields(platform: string): Record<string, string> {
  if (platform === "ubuntu") return TS_UBUNTU_DEFAULT_FIELDS;
  if (platform === "debian") return TS_DEBIAN_DEFAULT_FIELDS;
  return TS_DEFAULT_FIELDS;
}

const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const IPV4_CIDR_RE = /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/;
const TS_KIND_LABELS: Record<string, string> = {
  client: "Client",
  server: "Server",
};
/** Field set for freshly added sequences (mirrors the sidecar seeds). */
const TS_DEFAULT_FIELDS: Record<string, string> = {
  computerName: "{{SERIAL}}",
  network: "dhcp",
  ipCidr: "",
  gateway: "",
  dns1: "",
  dns2: "",
  dns3: "",
  joinDomain: "",
  joinCredential: "",
  machineOu: "",
  productKey: "",
};
let tsStepKeyCounter = 0;
/** Deep-copy sequences for editing, stamping each step with a UI-only stable
 * React key (index keys made focus jump on reorder/remove). */
function tsWithStepKeys(sequences: PxeBootTaskSequence[]): PxeBootTaskSequence[] {
  return sequences.map((s) => ({
    ...s,
    fields: { ...s.fields },
    steps: (s.steps ?? []).map((st) => ({ ...st, _key: `s${tsStepKeyCounter++}` })),
  }));
}

/** Strip the UI-only step keys before diffing against / sending to the sidecar. */
function tsStripStepKeys(sequences: PxeBootTaskSequence[]): PxeBootTaskSequence[] {
  return sequences.map((s) => ({
    ...s,
    steps: (s.steps ?? []).map(({ _key: _ignored, ...rest }) => rest),
  }));
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

/** Params for calls whose handlers resolve the image library (custom Downloads root). */
async function pxeSidecarParams(extra?: Record<string, unknown>) {
  const imageLibraryRoot = await getImageLibraryRoot();
  return { ...(imageLibraryRoot ? { imageLibraryRoot } : {}), ...extra };
}
/** Live status poll - skip while tab hidden or fetch in flight. */
const STATUS_POLL_MS = 8_000;

async function copyFieldValue(label: string, value: string) {
  try {
    await navigator.clipboard.writeText(value);
    toast.success(PLUGIN_TITLE, `${label} copied to clipboard.`);
  } catch {
    toast.error(PLUGIN_TITLE, "Could not copy to clipboard.");
  }
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "-";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatModified(iso?: string): string {
  if (!iso) return "-";
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

/** Suggested boot-WIM name when extracting from an ISO, e.g. "Win11_23H2" + "boot.wim" -> "Win11_23H2-boot.wim". */
/** Keeps a live log pane on its newest line (Craig, 2026-09-06: "TFTP log, imaging
 * clients and Caddy log should all scroll to latest"). Scrolls to the bottom when the
 * pane appears and whenever new content lands, unless the reader has scrolled up to
 * look at something - then it stays put until they come back to the bottom. Pass the
 * content that changes; give the element a key to reset the pin on a new selection. */
function useFollowTail<T extends HTMLElement>(content: unknown) {
  const ref = useRef<T | null>(null);
  const pinned = useRef(true);
  const seen = useRef<T | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (el !== seen.current) {
      seen.current = el;
      pinned.current = true;
    }
    if (pinned.current) el.scrollTop = el.scrollHeight;
    const onScroll = () => {
      pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    };
    el.addEventListener("scroll", onScroll);
    return () => el.removeEventListener("scroll", onScroll);
  }, [content]);
  return ref;
}

function formatAge(ageSeconds: number): string {
  if (ageSeconds < 60) return `${ageSeconds}s`;
  if (ageSeconds < 3600) return `${Math.floor(ageSeconds / 60)}m`;
  if (ageSeconds < 86400) return `${Math.floor(ageSeconds / 3600)}h ${Math.floor((ageSeconds % 3600) / 60)}m`;
  return `${Math.floor(ageSeconds / 86400)}d`;
}

function suggestedIsoWimName(isoPath: string, wimName: string): string {
  const isoBase = isoPath
    .replace(/^.*[/\\]/, "")
    .replace(/\.iso$/i, "")
    .replace(/[\\/:*?"<>|]/g, "_")
    .trim();
  const wimBase = wimName.replace(/^.*[/\\]/, "").replace(/\.wim$/i, "");
  return `${isoBase ? `${isoBase}-` : ""}${wimBase}.wim`;
}

function safeWimFileName(pathOrName: string): string {
  const base = pathOrName.replace(/^.*[/\\]/, "").trim();
  if (!base) {
    throw new Error("Invalid WIM file name.");
  }
  const name = /\.wim$/i.test(base) ? base : `${base}.wim`;
  if (/[\\/:*?"<>|]/.test(name)) {
    throw new Error("WIM file name contains invalid characters.");
  }
  return name;
}

/** PXE host settings edited in the panel - batched via Apply / Cancel (one menu rebuild). */
type PxeHostFormSnapshot = {
  httpPort: string;
  interfaceId: string;
  tftpMode: "router" | "standalone" | "proxy";
  tftpBootFile: string;
  smbShareEnabled: boolean;
  smbOverlayEnabled: boolean;
  overlayCreds: string;
  /** TFTP's macOS admin: "" = local-machine/admin, "vault:<name>" = a picked entry. */
  tftpAdminCreds: string;
  tftpd64Path: string;
};

function normalizeOverlayCreds(raw: string | undefined): string {
  // The deploy credential always defaults: there is no "blank" mode. A client
  // without a credential cannot open the guest-off Deploy$, and the old silent
  // downgrade to blank hung a real boot at net use (2026-08-24).
  const v = (raw ?? "").trim();
  if (v.startsWith("vault:")) return v;
  return "throwaway";
}

function pxeHostFormFromConfig(resp: PxeBootPluginConfigResponse): PxeHostFormSnapshot {
  const mode = resp.config.tftpMode;
  const smbOverlayEnabled = resp.config.smbOverlayEnabled === true;
  const overlayCreds = normalizeOverlayCreds(resp.config.deployOverlayCreds);
  return {
    httpPort: String(resp.config.httpPort ?? 8080),
    interfaceId: resp.config.interfaceId ?? "",
    tftpMode: mode === "standalone" || mode === "proxy" || mode === "router" ? mode : "router",
    tftpBootFile: resp.config.tftpBootFile ?? resp.status?.tftpBootFile ?? BOOT_FILE_NAME,
    smbShareEnabled: resp.config.smbShareEnabled === true,
    smbOverlayEnabled,
    overlayCreds,
    tftpAdminCreds: (resp.config.tftpAdminCreds ?? "").startsWith("vault:") ? (resp.config.tftpAdminCreds ?? "") : "",
    tftpd64Path: resp.config.tftpd64Path ?? "",
  };
}

const PXE_HOST_FIELD_LABELS: Record<keyof PxeHostFormSnapshot, string> = {
  httpPort: "HTTP port",
  interfaceId: "Ethernet adapter",
  tftpMode: "TFTP mode",
  tftpBootFile: "Option 67",
  smbShareEnabled: "SMB share",
  smbOverlayEnabled: "Deploy source",
  overlayCreds: "SMB credential",
  tftpAdminCreds: "TFTP credential",
  tftpd64Path: "Tftpd64 path",
};

/** A Netboot service block's header: name ........ switch  state. */
function ServiceHeader({
  label,
  running,
  checked,
  runningText = "running",
  stoppedText = "stopped",
  dirty,
  title,
  disabled,
  onToggle,
}: {
  label: string;
  running: boolean;
  /** Switch position when it differs from `running` (SMB: enabled vs shared). */
  checked?: boolean;
  runningText?: string;
  stoppedText?: string;
  dirty?: boolean;
  title?: string;
  disabled?: boolean;
  onToggle: (on: boolean) => void;
}) {
  return (
    <label className="netboot-service-head" title={title}>
      <span className="text-[12.5px] font-medium" style={{ color: dirty ? "var(--amber)" : "var(--text)" }}>
        {label}
      </span>
      <span className="netboot-leader" aria-hidden />
      <input
        type="checkbox"
        checked={checked ?? running}
        disabled={disabled}
        title={`Start or stop ${label}`}
        onChange={(e) => onToggle(e.target.checked)}
      />
      <span className="mono w-16 text-[10.5px]" style={{ color: running ? "var(--green)" : "var(--text3)" }}>
        {running ? runningText : stoppedText}
      </span>
    </label>
  );
}

/** "inherited" marker for a per-boot-image branding row that follows the global set. */
function InheritedTag() {
  return (
    <span className="badge" style={{ color: "var(--text3)", borderColor: "var(--border)" }} title="Not set for this boot image - follows All boot images">
      inherited
    </span>
  );
}

function serviceDotState(running: boolean): SessionState {
  return running ? "connected" : "unknown";
}

/** Which blocks this mount renders - one MDT node each. */
export type PxeSection = "host" | "pxeLog" | "imagingClients" | "httpFetches" | "bootImages" | "taskSequences";

const ALL_SECTIONS: PxeSection[] = ["host", "pxeLog", "imagingClients", "httpFetches", "bootImages", "taskSequences"];

export function PxeWorkspace({
  sections = ALL_SECTIONS,
  title,
}: {
  sections?: readonly PxeSection[];
  title?: string;
} = {}) {
  const show = (key: PxeSection) => sections.includes(key);
  // A section that owns its whole panel doesn't need a heading (the panel title
  // says it) or a disclosure caret (there is nothing to collapse away from).
  const solo = sections.length === 1;
  const {
    data,
    loading: configLoading,
    error: configError,
    refetch: refetchConfig,
  } = useCachedQuery<PxeBootPluginConfigResponse>(
    PXE_BOOT_CONFIG_CACHE_KEY,
    () => sidecar.invoke<PxeBootPluginConfigResponse>("GetPxeBootPluginConfig"),
    // Live: services can be started/stopped outside the app.
    { ttlMs: 0, pollMs: STATUS_POLL_MS, invalidateOnRefetch: false },
  );
  const loading = configLoading && !data;
  // No "Refreshing..." line: this view polls every 8s, so the flag is true most of the
  // time and reads as permanently stuck (field, 2026-08-22) - especially on a screen with
  // nothing in it yet. The cached data stays on screen and updates silently instead.

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const lists = await sidecar.invoke<TaskSequenceLibraryLists>("GetTaskSequenceStepLibrary");
        if (alive) setStepLibrary(lists);
      } catch {
        /* library is a convenience - the manual Reg/Command/PowerShell buttons still work */
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const [busy, setBusy] = useState(false);
  // A service start now runs in a child process, so the button has to stay in
  // "Starting..." until the job-finished event lands rather than until the call returns.
  const [servicesStarting, setServicesStarting] = useState(false);
  // Which verb handed the services to the child: the job-finished toast says "started"
  // or "restarted" from this, and the menu label "Starting..." / "Restarting...".
  const servicesVerbRef = useRef<"start" | "restart">("start");
  const [restartConfirm, setRestartConfirm] = useState<PxeBootServiceRestartBlocked | null>(null);
  const [menuRebuildMessage, setMenuRebuildMessage] = useState<string | null>(null);
  const [httpPort, setHttpPort] = useState("8080");
  const [interfaceId, setInterfaceId] = useState("");
  const [tftpd64Path, setTftpd64Path] = useState("");
  const [tftpMode, setTftpMode] = useState<"router" | "standalone" | "proxy">("router");
  const [smbShareEnabled, setSmbShareEnabled] = useState(false);
  const [smbOverlayEnabled, setSmbOverlayEnabled] = useState(false);
  const [overlayCreds, setOverlayCreds] = useState<string>("throwaway");
  const [tftpAdminCreds, setTftpAdminCreds] = useState<string>("");
  const [tftpBootFile, setTftpBootFile] = useState(BOOT_FILE_NAME);
  const [removeTarget, setRemoveTarget] = useState<PxeBootWimEntry | null>(null);
  const [replaceConfirm, setReplaceConfirm] = useState<{ sourcePath: string; fileName: string } | null>(null);
  const [isoWimPick, setIsoWimPick] = useState<{
    isoPath: string;
    isoFileName: string;
    entries: PxeBootIsoWimEntry[];
    selected: string;
  } | null>(null);
  const [isoWimReplace, setIsoWimReplace] = useState<{
    isoPath: string;
    entry: PxeBootIsoWimEntry;
    targetFileName: string;
  } | null>(null);
  const [pxeHostExpanded, setPxeHostExpanded] = useState(true);
  const [logExpanded, setLogExpanded] = useState(true);
  const [logTail, setLogTail] = useState<PxeBootLogTailResponse | null>(null);
  const logTailRef = useFollowTail<HTMLPreElement>(logTail);
  const [logLoading, setLogLoading] = useState(false);
  const [imagingExpanded, setImagingExpanded] = useState(true);
  // Caddy's HTTP access log - infrastructure diagnostics, collapsed by default.
  const [httpFetchExpanded, setHttpFetchExpanded] = useState(false);
  const [httpFetches, setHttpFetches] = useState<PxeBootHttpAccessResponse | null>(null);
  const httpFetchesRef = useFollowTail<HTMLDivElement>(httpFetches);
  const [imagingClients, setImagingClients] = useState<PxeBootImagingClient[] | null>(null);
  const [imagingSelected, setImagingSelected] = useState<string | null>(null);
  const [imagingLog, setImagingLog] = useState<PxeBootImagingClientLogResponse | null>(null);
  const imagingLogRef = useFollowTail<HTMLPreElement>(imagingLog);
  const [imagingLoading, setImagingLoading] = useState(false);
  const [tsExpanded, setTsExpanded] = useState(true);
  const [tsPayload, setTsPayload] = useState<PxeBootTaskSequencesPayload | null>(null);
  // Static settings catalog, split client/server. Fetched once and cached against its
  // version - it only changes when the product ships new entries.
  const [stepLibrary, setStepLibrary] = useState<TaskSequenceLibraryLists | null>(null);
  // Per-sequence pick in the "add from library" row: { entryId, value }.
  const [libraryPick, setLibraryPick] = useState<Record<string, { entryId: string; value: string }>>({});
  const [libraryBusy, setLibraryBusy] = useState(false);
  // Editable working copy - Save publishes the whole set.
  const [tsEdit, setTsEdit] = useState<PxeBootTaskSequence[] | null>(null);
  // Install image sources for the per-sequence image dropdown. Seeded from the task
  // sequence payload (cached editions only - no ISO is mounted on a panel load); the
  // "Read editions" button asks the sidecar to mount and read what it has not seen.
  const [installImages, setInstallImages] = useState<PxeBootInstallImageEntry[]>([]);
  const [installImagesBusy, setInstallImagesBusy] = useState(false);
  // Boot WIM customisation: the WinPE background, injected as an overlay at boot.
  const [branding, setBranding] = useState<PxeBootBrandingStatus | null>(null);
  // Which boot image the branding rows edit: "" = all boot images (the global set),
  // else one WIM's own overrides over it (Craig, 2026-11-19: per boot image).
  const [brandingWim, setBrandingWim] = useState("");
  const brandingParams = useMemo(() => (brandingWim ? { wimName: brandingWim } : {}), [brandingWim]);
  const loadBranding = useCallback(async () => {
    try {
      const s = await sidecar.invoke<PxeBootBrandingStatus>("GetPxeBootBrandingStatus", brandingParams);
      setBranding(s);
      setDeployTitle(s.deployTitle ?? "");
      setUiAccent(s.uiAccent ? `#${s.uiAccent}` : "");
      setUiPanel(s.uiPanel ? `#${s.uiPanel}` : "");
    } catch {
      /* panel still works without it */
    }
  }, [brandingParams]);
  const pickWinpeBackground = useCallback(async () => {
    const picked = await open({
      multiple: false,
      filters: [{ name: "Picture", extensions: ["jpg", "jpeg", "png", "bmp"] }],
    });
    if (!picked || Array.isArray(picked)) return;
    try {
      setBranding(
        await sidecar.invoke<PxeBootBrandingStatus>("SetPxeBootBrandingImage", { sourcePath: picked, ...brandingParams }),
      );
      toast.success(PLUGIN_TITLE, "Background set - it applies on the next boot.");
    } catch (e) {
      toast.error(PLUGIN_TITLE, e instanceof Error ? e.message : String(e));
    }
  }, [brandingParams]);
  // wdk-ui panel colours; "" = built-in scheme. Kept as #RRGGBB for the pickers.
  const [uiAccent, setUiAccent] = useState("");
  const [uiPanel, setUiPanel] = useState("");
  const saveUiColors = useCallback(async (accent: string, panel: string) => {
    try {
      const s = await sidecar.invoke<PxeBootBrandingStatus>("SetPxeBootDeployUiColors", {
        accent: accent.replace(/^#/, ""),
        panel: panel.replace(/^#/, ""),
        ...brandingParams,
      });
      setBranding(s);
      setUiAccent(s.uiAccent ? `#${s.uiAccent}` : "");
      setUiPanel(s.uiPanel ? `#${s.uiPanel}` : "");
    } catch (e) {
      toast.error(PLUGIN_TITLE, e instanceof Error ? e.message : String(e));
    }
  }, [brandingParams]);
  const [deployTitle, setDeployTitle] = useState("");
  const saveDeployTitle = useCallback(async (title: string) => {
    try {
      const s = await sidecar.invoke<PxeBootBrandingStatus>("SetPxeBootDeployUiTitle", { title, ...brandingParams });
      setBranding(s);
      setDeployTitle(s.deployTitle ?? "");
    } catch (e) {
      toast.error(PLUGIN_TITLE, e instanceof Error ? e.message : String(e));
    }
  }, [brandingParams]);
  const clearWinpeBackground = useCallback(async () => {
    try {
      const s = await sidecar.invoke<PxeBootBrandingStatus>("ClearPxeBootBrandingImage", brandingParams);
      setBranding(s);
      toast.success(
        PLUGIN_TITLE,
        brandingWim
          ? "Background follows all boot images again - it applies on the next boot."
          : s.winpeBackground?.present
            ? "Background reset to the default - it applies on the next boot."
            : "Background cleared.",
      );
    } catch (e) {
      toast.error(PLUGIN_TITLE, e instanceof Error ? e.message : String(e));
    }
  }, [brandingParams, brandingWim]);
  // Domain join is an optional addition, not part of every sequence: a sequence is
  // "joining" when it has a domain set, or when the operator has just ticked the box
  // and has not typed one yet.
  const [tsJoinOptIn, setTsJoinOptIn] = useState<Set<string>>(new Set());
  // Vault secrets offered as join credentials, and the editor that manages them.
  const [vaultSecrets, setVaultSecrets] = useState<VaultSecretSummary[]>([]);
  // target: which field the picked credential lands in - the Windows join credential,
  // the Windows local account, or a Debian sequence's first user.
  const [vaultEditor, setVaultEditor] = useState<{ open: boolean; seqId?: string; target?: "join" | "account" | "debianUser" }>({ open: false });

  const loadVaultSecrets = useCallback(async () => {
    try {
      const data = await sidecar.invoke<VaultSecretsResponse>("ListVaultSecrets");
      setVaultSecrets(data?.secrets ?? []);
    } catch {
      /* vault may be unavailable - the picker just offers deploy-time fill */
    }
  }, []);

  useEffect(() => {
    void loadVaultSecrets();
    void loadBranding();
  }, [loadVaultSecrets, loadBranding]);

  /** The library list that applies to a sequence: client sequences get the client list. */
  const libraryFor = useCallback(
    (kind: string): TaskSequenceLibraryEntry[] =>
      kind === "server" ? (stepLibrary?.server ?? []) : (stepLibrary?.client ?? []),
    [stepLibrary],
  );

  const addStepFromLibrary = useCallback(
    async (seqId: string, kind: string) => {
      const pick = libraryPick[seqId];
      if (!pick?.entryId) return;
      const entry = libraryFor(kind).find((e) => e.id === pick.entryId);
      setLibraryBusy(true);
      try {
        // The sidecar builds the step: substitution and validation stay server-side.
        const step = await sidecar.invoke<PxeBootTaskSequenceStep>("GetTaskSequenceStepFromLibrary", {
          entryId: pick.entryId,
          value: pick.value ?? "",
        });
        setTsEdit((prev) =>
          (prev ?? []).map((s) =>
            s.id === seqId
              ? { ...s, steps: [...(s.steps ?? []), { ...step, _key: `s${tsStepKeyCounter++}` }] }
              : s,
          ),
        );
        setLibraryPick((prev) => ({ ...prev, [seqId]: { entryId: "", value: "" } }));
        toast.success("Task sequences", `Added "${entry?.name ?? pick.entryId}" - remember to Save.`);
      } catch (e) {
        toast.error("Task sequences", e instanceof Error ? e.message : String(e));
      } finally {
        setLibraryBusy(false);
      }
    },
    [libraryFor, libraryPick],
  );
  const [tsSelectedId, setTsSelectedId] = useState<string | null>(null);
  const [tsSaving, setTsSaving] = useState(false);
  const [tsNewName, setTsNewName] = useState("");
  /** Chosen when a sequence is created: it decides which answer file it compiles
   * to, and therefore which fields the editor offers. Not changed afterwards,
   * because the field sets do not overlap. */
  const [tsNewPlatform, setTsNewPlatform] = useState("windows");
  // The Linux installers a Debian sequence can bind to (Operating Systems > Linux
  // network installers). Read when the node opens; the list is small and live.
  const [tsLinuxInstallers, setTsLinuxInstallers] = useState<PxeBootLinuxNetbootEntry[]>([]);
  // Sequences whose local-domain machine OU is in "Custom..." free-text mode (the
  // select alone can't tell "custom equals the suggestion" from "picked the suggestion").
  // Preselected deploy-client menu item ("" = tech picks at the device).
  const [tsDefaultId, setTsDefaultId] = useState("");
  // Visible DNS rows per sequence (1-3; the values live in fields dns1..dns3).
  const [tsDnsVisible, setTsDnsVisible] = useState<Record<string, number>>({});
  const [credentialsOpen, setCredentialsOpen] = useState(false);

  const savedFormRef = useRef<PxeHostFormSnapshot | null>(null);
  const [savedFormVersion, setSavedFormVersion] = useState(0);

  const status: PxeBootPluginStatus | null = data?.status ?? null;
  const adapters: PxeBootNetworkAdapter[] = status?.adapters ?? [];
  const wims: PxeBootWimEntry[] = status?.wims ?? data?.layout.wims ?? [];

  const applyLibrary = useCallback((library: PxeBootWimLibraryResponse, options?: { retainStatus?: boolean }) => {
    applyPxeBootLibraryToCache(library, options);
  }, []);

  const syncFormFromConfig = useCallback((resp: PxeBootPluginConfigResponse) => {
    const snapshot = pxeHostFormFromConfig(resp);
    savedFormRef.current = snapshot;
    setSavedFormVersion((v) => v + 1);
    setHttpPort(snapshot.httpPort);
    setInterfaceId(snapshot.interfaceId);
    setTftpd64Path(snapshot.tftpd64Path);
    setTftpMode(snapshot.tftpMode);
    setTftpBootFile(snapshot.tftpBootFile);
    setSmbShareEnabled(snapshot.smbShareEnabled);
    setSmbOverlayEnabled(snapshot.smbOverlayEnabled);
    setOverlayCreds(snapshot.overlayCreds);
    setTftpAdminCreds(snapshot.tftpAdminCreds);
  }, []);

  const reloadConfig = useCallback(() => {
    // Soft-invalidate: mark the cache stale (forces a real refetch past the TTL) but
    // keep the current data on screen so the whole panel doesn't blank out to
    // "Loading Netboot status..." for a few seconds during a stop/start cycle.
    revalidateQueryKey(PXE_BOOT_CONFIG_CACHE_KEY);
    refetchConfig();
  }, [refetchConfig]);

  // Read inside the job-finished handler without resubscribing on every poll.
  const tccBlockedRef = useRef(false);
  useEffect(() => {
    tccBlockedRef.current = Boolean(data?.smbShare?.tccBlocked);
  }, [data?.smbShare?.tccBlocked]);

  // Background jobs report back here. 'pxe-services' is a service start that was
  // handed to a child process so the dispatch loop stayed free for everything else.
  useEffect(() => {
    const unsub = onSidecarEvent((ev) => {
      if (ev.event !== "job-finished") return;
      const d = ev.data as PxeBootJobFinishedEvent | undefined;
      if (!d || d.job !== "pxe-services") return;
      setServicesStarting(false);
      setBusy(false);
      const done = servicesVerbRef.current === "restart" ? "restarted" : "started";
      if (!d.ok) {
        toast.error(PLUGIN_TITLE, d.error ?? `The services could not be ${done}.`);
        void reloadConfig();
        return;
      }
      const s = d.result;
      if (s) {
        patchPxeBootPanelStatus(s);
        if (s.httpRunning && !tccBlockedRef.current) setSmbShareEnabled(true);
      }
      if (s?.httpRunning && s?.tftpRunning) {
        toast.info(PLUGIN_TITLE, `TFTP + HTTP ${done}.`);
      } else if (s?.httpRunning && s?.tftpLastError) {
        toast.info(PLUGIN_TITLE, `HTTP ${done}. TFTP was not ${done} - see TFTP section below.`);
      } else if (s?.httpRunning) {
        toast.info(PLUGIN_TITLE, `HTTP ${done}.`);
      } else if (s?.tftpRunning) {
        toast.info(PLUGIN_TITLE, `TFTP ${done}.`);
      } else {
        toast.info(PLUGIN_TITLE, `Services ${done} (see status).`);
      }
      void reloadConfig();
    });
    return () => {
      void unsub.then((f) => f());
    };
  }, [reloadConfig]);


  const formInitRef = useRef(false);
  useEffect(() => {
    if (!data || formInitRef.current) return;
    formInitRef.current = true;
    syncFormFromConfig(data);
  }, [data, syncFormFromConfig]);

  useEffect(() => {
    let inFlight = false;

    const poll = () => {
      if (document.hidden || inFlight) return;
      inFlight = true;
      void sidecar
        .invoke<PxeBootPluginStatus>("GetPxeBootPluginStatus")
        .then((s) =>
          patchPxeBootPanelData((prev) => {
            if (!prev) return prev;
            return { ...prev, status: s };
          }),
        )
        .catch(() => undefined)
        .finally(() => {
          inFlight = false;
        });
    };

    const onVisibility = () => {
      if (!document.hidden) poll();
    };
    document.addEventListener("visibilitychange", onVisibility);
    const timer = window.setInterval(poll, STATUS_POLL_MS);
    poll();

    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearInterval(timer);
    };
  }, []);

  const refreshLog = useCallback(async () => {
    setLogLoading(true);
    try {
      const resp = await sidecar.invoke<PxeBootLogTailResponse>("GetPxeBootLogTail", { maxLines: 200 });
      setLogTail(resp);
    } catch {
      // Keep the previously shown lines on a transient read failure.
    } finally {
      setLogLoading(false);
    }
  }, []);

  // Live-tail the PXE/TFTP log only while the dropdown is open (cheap read, 3s cadence).
  useEffect(() => {
    if (!logExpanded) return;
    let active = true;
    const tick = () => {
      if (document.hidden) return;
      void sidecar
        .invoke<PxeBootLogTailResponse>("GetPxeBootLogTail", { maxLines: 200 })
        .then((resp) => {
          if (active) setLogTail(resp);
        })
        .catch(() => undefined);
    };
    tick();
    const timer = window.setInterval(tick, 3_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [logExpanded]);

  const refreshImagingClients = useCallback(async () => {
    setImagingLoading(true);
    try {
      const resp = await sidecar.invoke<PxeBootImagingClientsResponse>("GetPxeBootImagingClients");
      setImagingClients(resp.clients ?? []);
    } catch {
      // Keep the previously shown clients on a transient read failure.
    } finally {
      setImagingLoading(false);
    }
  }, []);

  // Poll the imaging-client list only while the dropdown is open (cheap dir scan, 5s cadence).
  useEffect(() => {
    if (!imagingExpanded) return;
    let active = true;
    const tick = () => {
      if (document.hidden) return;
      void sidecar
        .invoke<PxeBootImagingClientsResponse>("GetPxeBootImagingClients")
        .then((resp) => {
          if (active) setImagingClients(resp.clients ?? []);
        })
        .catch(() => undefined);
    };
    tick();
    const timer = window.setInterval(tick, 5_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [imagingExpanded]);

  // The HTTP access tail only while its section is open (file tail, 5s cadence).
  useEffect(() => {
    if (!httpFetchExpanded) return;
    let active = true;
    const tick = () => {
      if (document.hidden) return;
      void sidecar
        .invoke<PxeBootHttpAccessResponse>("GetPxeBootHttpAccessTail")
        .then((resp) => {
          if (active) setHttpFetches(resp);
        })
        .catch(() => undefined);
    };
    tick();
    const timer = window.setInterval(tick, 5_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [httpFetchExpanded]);

  // Live-tail the selected client's imaging log while visible (3s cadence, like the TFTP log).
  useEffect(() => {
    if (!imagingExpanded || !imagingSelected) return;
    let active = true;
    const tick = () => {
      if (document.hidden) return;
      void sidecar
        .invoke<PxeBootImagingClientLogResponse>("GetPxeBootImagingClientLog", {
          serial: imagingSelected,
          maxLines: 300,
        })
        .then((resp) => {
          if (active) setImagingLog(resp);
        })
        .catch(() => undefined);
    };
    tick();
    const timer = window.setInterval(tick, 3_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [imagingExpanded, imagingSelected]);

  useEffect(() => {
    if (!tsExpanded) return;
    let cancelled = false;
    void (async () => {
      try {
        const data = await sidecar.invoke<PxeBootTaskSequencesPayload>(
          "GetPxeBootTaskSequences",
          await pxeSidecarParams(),
        );
        if (cancelled) return;
        setTsPayload(data);
        setTsEdit(tsWithStepKeys(data.sequences));
        setTsDefaultId(data.defaultSequenceId ?? "");
        setInstallImages(data.installImages ?? []);
      } catch (e) {
        if (!cancelled) toast.error("Task sequences", e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [tsExpanded]);

  useEffect(() => {
    if (!tsExpanded) return;
    let cancelled = false;
    void (async () => {
      try {
        const data = await sidecar.invoke<PxeBootLinuxNetbootResponse>("ListPxeBootLinuxNetboot");
        if (!cancelled) setTsLinuxInstallers(data?.entries ?? []);
      } catch {
        if (!cancelled) setTsLinuxInstallers([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [tsExpanded]);

  const tsDirty = useMemo(() => {
    if (!tsPayload || !tsEdit) return false;
    if (tsDefaultId !== (tsPayload.defaultSequenceId ?? "")) return true;
    return JSON.stringify(tsPayload.sequences) !== JSON.stringify(tsStripStepKeys(tsEdit));
  }, [tsPayload, tsEdit, tsDefaultId]);

  /** First blocking problem across ENABLED sequences (disabled drafts may stay
   * incomplete). Static networking requires IP (CIDR) + gateway + first DNS. */
  /** Every field currently blocking a save, keyed "<sequenceId>:<field>" - the UI marks
   * them all in amber rather than explaining in prose (Craig, 2026-08-22: "orange around
   * the invalid field/s is all it needs"). dns1..dns3 all report as dns1: they share one
   * editor row. */
  const tsInvalid = useMemo(() => {
    const bad = new Set<string>();
    let first: string | null = null;
    for (const s of tsEdit ?? []) {
      if (!s.enabled) continue;
      const note = (field: string, message: string) => {
        bad.add(`${s.id}:${field}`);
        first ??= `${s.name}: ${message}`;
      };
      if (s.fields.network === "static") {
        if (!IPV4_CIDR_RE.test((s.fields.ipCidr ?? "").trim())) {
          note("ipCidr", "IP address must be IPv4/CIDR (e.g. 10.150.198.20/23).");
        }
        if (!IPV4_RE.test((s.fields.gateway ?? "").trim())) {
          note("gateway", "Gateway must be an IPv4 address.");
        }
        const dns = [s.fields.dns1, s.fields.dns2, s.fields.dns3].map((v) => (v ?? "").trim());
        if (!dns[0]) note("dns1", "at least one DNS server is required for Static IP.");
        for (let i = 0; i < dns.length; i++) {
          if (dns[i] && !IPV4_RE.test(dns[i])) note(`dns${i + 1}`, "DNS entries must be IPv4 addresses.");
        }
      }
      // A local account that cannot resolve a password is silently dropped from the
      // unattend (login-less machine, Craig 2026-08-23) - catch it here instead.
      if (tsIsLinux(s)) {
        if (s.fields.userSource === "vault") {
          if (!(s.fields.userVaultSecret ?? "").trim()) note("userVaultSecret", "pick a vault credential for the first user.");
        } else if (!/^[a-z][-a-z0-9_]*$/.test((s.fields.username ?? "").trim())) {
          note("username", "the first user name must be lower-case letters, digits, - or _, starting with a letter.");
        }
        if ((s.fields.runScriptFile ?? "") === "url" && !/^https?:\/\/\S+$/i.test((s.fields.runScriptUrl ?? "").trim())) {
          note("runScriptUrl", "the first-boot script URL must start with http:// or https://.");
        }
      }
      // A script step with nothing to fetch would be dropped by the normaliser on save.
      (s.steps ?? []).forEach((st, i) => {
        if (st.type !== "script") return;
        if (!(st.file ?? "").trim() && !/^https?:\/\/\S+$/i.test((st.url ?? "").trim())) {
          note(`step:${i}`, `step ${i + 1}: pick a script from the library or give a full http(s) URL.`);
        }
      });
      // A preseed has its own first-user fields; the Windows local account never
      // applies to it, so it must not block the save either.
      const acct = tsIsLinux(s) ? undefined : s.localAccount;
      const acctMode = acct?.mode ?? (acct?.enabled ? (acct.passwordSource === "vault" ? "vault" : "manual") : "none");
      if (acct && acctMode === "vault") {
        if (!(acct.vaultSecret ?? "").trim()) {
          note("account:vaultSecret", "pick a vault credential for the local account.");
        }
      } else if (acct && acctMode === "manual") {
        if (!(acct.passwordPlain ?? "").trim() && !acct.password) {
          note("account:password", "the manual local account needs a password.");
        }
      }
    }
    return { fields: bad, first };
  }, [tsEdit]);
  // Kept as a string for the disabled button's tooltip.
  const tsValidationError = tsInvalid.first;

  /** Outline for the one field currently blocking a save. */
  const tsFieldOutline = useCallback(
    (seqId: string, key: string): CSSProperties | undefined =>
      tsInvalid.fields.has(`${seqId}:${key}`) ? { borderColor: "var(--amber)" } : undefined,
    [tsInvalid],
  );


  const saveTaskSequences = useCallback(async () => {
    if (!tsEdit) return;
    setTsSaving(true);
    try {
      const data = await sidecar.invoke<PxeBootTaskSequencesPayload>(
        "SavePxeBootTaskSequences",
        await pxeSidecarParams({ sequences: tsStripStepKeys(tsEdit), defaultSequenceId: tsDefaultId }),
      );
      setTsPayload(data);
      setTsEdit(tsWithStepKeys(data.sequences));
      setTsDefaultId(data.defaultSequenceId ?? "");
      if (data.installImages) setInstallImages(data.installImages);
      toast.success("Task sequences", `${data.publishedFiles.length} published to the deploy share.`);
    } catch (e) {
      toast.error("Task sequences", e instanceof Error ? e.message : String(e));
    } finally {
      setTsSaving(false);
    }
  }, [tsEdit, tsDefaultId]);

  const readInstallImageEditions = useCallback(async () => {
    setInstallImagesBusy(true);
    try {
      const data = await sidecar.invoke<{ images: PxeBootInstallImageEntry[]; unread: number }>(
        "ListPxeBootInstallImages",
        await pxeSidecarParams({ refresh: true }),
      );
      setInstallImages(data.images ?? []);
      const read = (data.images ?? []).filter((e) => e.imagesKnown).length;
      toast.success("Windows images", `${read} source(s) read.`);
    } catch (e) {
      toast.error("Windows images", e instanceof Error ? e.message : String(e));
    } finally {
      setInstallImagesBusy(false);
    }
  }, []);

  const clearImagingLogs = useCallback(async () => {
    try {
      await sidecar.invoke("ClearPxeBootImagingLogs");
      setImagingClients([]);
      setImagingSelected(null);
      setImagingLog(null);
      toast.success("Imaging logs cleared");
    } catch (err) {
      toast.error(`Failed to clear imaging logs: ${String(err)}`);
    }
  }, []);

  const clearPxeLog = useCallback(async () => {
    try {
      const res = await sidecar.invoke<{ cleared: boolean }>("ClearPxeBootLogTail");
      await refreshLog();
      toast.success(res?.cleared ? "PXE activity log cleared" : "PXE activity log was already empty");
    } catch (err) {
      toast.error(`Failed to clear PXE log: ${String(err)}`);
    }
  }, []);

  const syncConfigFromResponse = useCallback(
    (resp: PxeBootPluginConfigResponse) => {
      setPxeBootPanelData(resp);
      syncFormFromConfig(resp);
    },
    [syncFormFromConfig],
  );

  /** macOS: open admin password dialog immediately (sidecar returns while dialog stays open). */
  const prefetchMacAdminForPxe = useCallback(async (): Promise<boolean> => {
    if (status?.platform !== "macos" || status?.macOsAdminCredentialCached) {
      return true;
    }
    try {
      await sidecar.invoke("PrefetchMacOsAdminCredential", { purpose: "pxe" });
      return true;
    } catch (e) {
      toast.error(PLUGIN_TITLE, e instanceof Error ? e.message : String(e));
      return false;
    }
  }, [status?.macOsAdminCredentialCached, status?.platform]);

  const persistConfig = useCallback(
    async (
      overrides?: Partial<SetPxeBootPluginConfigParams>,
      opts?: { skipMenuRegen?: boolean },
    ): Promise<boolean> => {
      const portRaw = overrides?.httpPort ?? parseInt(httpPort.trim(), 10);
      const port = typeof portRaw === "number" ? portRaw : parseInt(String(portRaw), 10);
      if (!Number.isFinite(port) || port < 1 || port > 65535) {
        if (overrides?.httpPort === undefined) {
          toast.error(PLUGIN_TITLE, "HTTP port must be 1-65535.");
        }
        return false;
      }
      try {
        const params: SetPxeBootPluginConfigParams = {
          httpPort: port,
          interfaceId: overrides?.interfaceId ?? (interfaceId.trim() || undefined),
          tftpd64Path: overrides?.tftpd64Path ?? (tftpd64Path.trim() || undefined),
          tftpMode: overrides?.tftpMode ?? tftpMode,
          skipMenuRegen: opts?.skipMenuRegen ?? overrides?.skipMenuRegen,
        };
        // Only send when explicitly changed - Start PXE and other saves must not clobber Option 67.
        if (overrides?.tftpBootFile !== undefined) {
          params.tftpBootFile = overrides.tftpBootFile;
        }
        if (overrides?.smbShareEnabled !== undefined) {
          params.smbShareEnabled = overrides.smbShareEnabled;
        }
        if (overrides?.smbOverlayEnabled !== undefined) {
          params.smbOverlayEnabled = overrides.smbOverlayEnabled;
        }
        if (overrides?.deployOverlayCreds !== undefined) {
          params.deployOverlayCreds = overrides.deployOverlayCreds;
        }
        if (overrides?.tftpAdminCreds !== undefined) {
          params.tftpAdminCreds = overrides.tftpAdminCreds;
        }
        const resp = await sidecar.invoke<PxeBootPluginConfigResponse>("SetPxeBootPluginConfig", params);
        syncConfigFromResponse(resp);
        return true;
      } catch (e) {
        toast.error(PLUGIN_TITLE, e instanceof Error ? e.message : String(e));
        return false;
      }
    },
    [httpPort, interfaceId, syncConfigFromResponse, tftpd64Path, tftpMode],
  );

  const withMenuRebuild = useCallback(async (run: () => Promise<void>) => {
    setMenuRebuildMessage(MENU_REBUILD_MESSAGE);
    setBusy(true);
    await delayMs(MENU_REBUILD_PAINT_MS);
    const started = Date.now();
    try {
      await run();
    } catch (e) {
      toast.error(PLUGIN_TITLE, e instanceof Error ? e.message : String(e));
    } finally {
      const remaining = MENU_REBUILD_MIN_MS - (Date.now() - started);
      if (remaining > 0) {
        await delayMs(remaining);
      }
      setMenuRebuildMessage(null);
      setBusy(false);
    }
  }, []);

  const applyConfigChange = useCallback(
    async (
      overrides: Partial<SetPxeBootPluginConfigParams>,
      opts?: { toast?: string; revert?: () => void; skipMenuRegen?: boolean },
    ): Promise<boolean> => {
      if (busy || loading || menuRebuildMessage) return false;
      let ok = false;
      await withMenuRebuild(async () => {
        ok = await persistConfig(overrides, { skipMenuRegen: opts?.skipMenuRegen });
        if (ok) {
          if (opts?.toast) toast.info(PLUGIN_TITLE, opts.toast);
        } else if (opts?.revert) {
          opts.revert();
        }
      });
      return ok;
    },
    [busy, loading, menuRebuildMessage, persistConfig, withMenuRebuild],
  );

  const currentHostForm = useMemo(
    (): PxeHostFormSnapshot => ({
      httpPort,
      interfaceId,
      tftpMode,
      tftpBootFile,
      smbShareEnabled,
      smbOverlayEnabled,
      overlayCreds,
      tftpAdminCreds,
      tftpd64Path,
    }),
    [httpPort, interfaceId, overlayCreds, tftpAdminCreds, smbOverlayEnabled, smbShareEnabled, tftpd64Path, tftpBootFile, tftpMode],
  );

  const dirtyHostFields = useMemo(() => {
    const saved = savedFormRef.current;
    if (!saved) return new Set<keyof PxeHostFormSnapshot>();
    const dirty = new Set<keyof PxeHostFormSnapshot>();
    (Object.keys(PXE_HOST_FIELD_LABELS) as (keyof PxeHostFormSnapshot)[]).forEach((key) => {
      if (currentHostForm[key] !== saved[key]) {
        dirty.add(key);
      }
    });
    return dirty;
  }, [currentHostForm, savedFormVersion]);

  const hostFormDirty = dirtyHostFields.size > 0;

  const dirtyHostSummary = useMemo(() => {
    if (!hostFormDirty) return "";
    return Array.from(dirtyHostFields)
      .map((key) => PXE_HOST_FIELD_LABELS[key])
      .join(", ");
  }, [dirtyHostFields, hostFormDirty]);

  const hostFieldDirty = useCallback((key: keyof PxeHostFormSnapshot) => dirtyHostFields.has(key), [dirtyHostFields]);

  const resetHostFormFromSaved = useCallback(() => {
    const saved = savedFormRef.current;
    if (!saved) return;
    setHttpPort(saved.httpPort);
    setInterfaceId(saved.interfaceId);
    setTftpMode(saved.tftpMode);
    setTftpBootFile(saved.tftpBootFile);
    setSmbShareEnabled(saved.smbShareEnabled);
    setSmbOverlayEnabled(saved.smbOverlayEnabled);
    setOverlayCreds(saved.overlayCreds);
    setTftpAdminCreds(saved.tftpAdminCreds);
    setTftpd64Path(saved.tftpd64Path);
  }, []);

  const applyHostFormChanges = useCallback(async () => {
    if (!hostFormDirty || busy || loading || menuRebuildMessage) return;
    const port = parseInt(httpPort.trim(), 10);
    if (!Number.isFinite(port) || port < 1 || port > 65535) {
      toast.error(PLUGIN_TITLE, "HTTP port must be 1-65535.");
      return;
    }
    const saved = savedFormRef.current;
    const onlyBootFile =
      saved &&
      dirtyHostFields.size === 1 &&
      dirtyHostFields.has("tftpBootFile");
    const overrides: Partial<SetPxeBootPluginConfigParams> = {
      httpPort: port,
      interfaceId: interfaceId.trim() || undefined,
      tftpMode,
      tftpBootFile,
      smbShareEnabled,
      smbOverlayEnabled,
      deployOverlayCreds: overlayCreds,
      tftpAdminCreds,
      tftpd64Path: tftpd64Path.trim() || undefined,
    };
    if (onlyBootFile) {
      setBusy(true);
      try {
        const ok = await persistConfig(overrides, { skipMenuRegen: true });
        if (ok) {
          toast.info(PLUGIN_TITLE, "Option 67 boot file applied.");
        }
      } finally {
        setBusy(false);
      }
      return;
    }
    await applyConfigChange(overrides, { toast: "PXE host settings applied." });
  }, [
    applyConfigChange,
    busy,
    dirtyHostFields,
    hostFormDirty,
    httpPort,
    interfaceId,
    loading,
    menuRebuildMessage,
    overlayCreds,
    tftpAdminCreds,
    persistConfig,
    smbOverlayEnabled,
    smbShareEnabled,
    tftpd64Path,
    tftpBootFile,
    tftpMode,
  ]);

  const cancelHostFormChanges = useCallback(() => {
    if (!hostFormDirty) return;
    resetHostFormFromSaved();
    toast.info(PLUGIN_TITLE, "Discarded unsaved PXE host changes.");
  }, [hostFormDirty, resetHostFormFromSaved]);

  const onInterfaceIdChange = useCallback((next: string) => {
    setInterfaceId(next);
  }, []);

  const onHttpPortChange = useCallback((next: string) => {
    setHttpPort(next);
  }, []);

  const onTftpModeChange = useCallback((next: "router" | "standalone" | "proxy") => {
    setTftpMode(next);
  }, []);

  const onSmbShareEnabledChange = useCallback((next: boolean) => {
    setSmbShareEnabled(next);
  }, []);

  const openFullDiskAccessForSmbd = useCallback(async () => {
    // smbd (not this app) is the process TCC blocks, so granting it Full Disk Access is
    // the only way to serve a Downloads/Desktop/Documents root. The sidecar opens the
    // FDA pane and reveals /usr/sbin/smbd in Finder (Tauri's shell `open` scope rejects
    // the x-apple.systempreferences: URL scheme, so both opens happen in the sidecar).
    try {
      await sidecar.invoke("RevealSmbdForFullDiskAccess");
    } catch (e) {
      toast.error(PLUGIN_TITLE, e instanceof Error ? e.message : String(e));
    }
  }, []);



  const onTftpd64PathChange = useCallback((next: string) => {
    setTftpd64Path(next);
  }, []);

  const executeImportWim = useCallback(
    async (sourcePath: string, targetFileName: string, replaceExisting: boolean) => {
      setBusy(true);
      try {
        toast.info(PLUGIN_TITLE, "Copying WIM into local store - large files may take several minutes.");
        const result = await sidecar.invoke<ImportPxeBootWimResult>("ImportPxeBootWim", {
          sourcePath,
          targetFileName,
          replaceExisting: replaceExisting || undefined,
        });
        applyLibrary(result.library);
        const bootNote =
          result.bootAssetsReady === false
            ? ""
            : result.bootAssetsPackaged && result.bootAssetsPackaged.length > 0
              ? " Boot files installed from app bundle."
              : result.bootAssetsExtracted && result.bootAssetsExtracted.length > 0
                ? " Boot files extracted from WIM."
                : " Ready for PXE.";
        toast.success(
          PLUGIN_TITLE,
          `${replaceExisting ? "Replaced" : "Added"} ${result.fileName} (${formatFileSize(result.sizeBytes)}).${bootNote}`,
        );
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        if (!replaceExisting && /already exists/i.test(message)) {
          setReplaceConfirm({ sourcePath, fileName: targetFileName });
          return;
        }
        toast.error(PLUGIN_TITLE, message);
      } finally {
        setBusy(false);
      }
    },
    [applyLibrary],
  );

  const importWim = useCallback(
    async (opts?: { replaceFileName?: string }) => {
      const picked = await open({
        multiple: false,
        filters: [{ name: "WIM boot image", extensions: ["wim"] }],
      });
      if (!picked || Array.isArray(picked)) return;

      let targetFileName: string;
      try {
        targetFileName = opts?.replaceFileName ?? safeWimFileName(picked);
      } catch (e) {
        toast.error(PLUGIN_TITLE, e instanceof Error ? e.message : String(e));
        return;
      }

      const exists = wims.some((w) => w.fileName === targetFileName);
      if (exists && !opts?.replaceFileName) {
        setReplaceConfirm({ sourcePath: picked, fileName: targetFileName });
        return;
      }

      await executeImportWim(picked, targetFileName, !!opts?.replaceFileName || exists);
    },
    [executeImportWim, wims],
  );

  const confirmReplaceWim = useCallback(async () => {
    if (!replaceConfirm) return;
    const pending = replaceConfirm;
    setReplaceConfirm(null);
    await executeImportWim(pending.sourcePath, pending.fileName, true);
  }, [executeImportWim, replaceConfirm]);

  const importWimFromIsoEntry = useCallback(
    async (isoPath: string, entry: PxeBootIsoWimEntry, replaceExisting: boolean, targetFileName?: string) => {
      const target = targetFileName ?? suggestedIsoWimName(isoPath, entry.name);
      setBusy(true);
      try {
        toast.info(PLUGIN_TITLE, `Extracting ${entry.name} from ISO - large images may take several minutes.`);
        const result = await sidecar.invoke<ImportPxeBootWimResult>("ImportPxeBootWimFromIso", {
          isoPath,
          wimPath: entry.path,
          targetFileName: target,
          replaceExisting: replaceExisting || undefined,
        });
        applyLibrary(result.library);
        const bootNote =
          result.bootAssetsReady === false
            ? ""
            : result.bootAssetsPackaged && result.bootAssetsPackaged.length > 0
              ? " Boot files installed from app bundle."
              : result.bootAssetsExtracted && result.bootAssetsExtracted.length > 0
                ? " Boot files extracted from WIM."
                : " Ready for PXE.";
        toast.success(
          PLUGIN_TITLE,
          `${replaceExisting ? "Replaced" : "Added"} ${result.fileName} (${formatFileSize(result.sizeBytes)}).${bootNote}`,
        );
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        if (!replaceExisting && /already exists/i.test(message)) {
          setIsoWimReplace({ isoPath, entry, targetFileName: target });
          return;
        }
        toast.error(PLUGIN_TITLE, message);
      } finally {
        setBusy(false);
      }
    },
    [applyLibrary],
  );

  const extractWimFromIso = useCallback(async () => {
    const picked = await open({
      multiple: false,
      filters: [{ name: "ISO image", extensions: ["iso"] }],
    });
    if (!picked || Array.isArray(picked)) return;

    let listing: ListPxeBootIsoWimsResult;
    setBusy(true);
    try {
      toast.info(PLUGIN_TITLE, "Inspecting ISO for boot images...");
      listing = await sidecar.invoke<ListPxeBootIsoWimsResult>("ListPxeBootIsoWims", { isoPath: picked });
    } catch (e) {
      toast.error(PLUGIN_TITLE, e instanceof Error ? e.message : String(e));
      return;
    } finally {
      setBusy(false);
    }

    const entries = listing.entries ?? [];
    if (entries.length === 0) {
      toast.error(PLUGIN_TITLE, "No .wim boot images found inside that ISO.");
      return;
    }
    if (entries.length === 1) {
      await importWimFromIsoEntry(picked, entries[0], false);
      return;
    }
    const preferred = entries.find((e) => e.name.toLowerCase() === "boot.wim") ?? entries[0];
    setIsoWimPick({ isoPath: picked, isoFileName: listing.isoFileName, entries, selected: preferred.path });
  }, [importWimFromIsoEntry]);

  const confirmIsoWimPick = useCallback(async () => {
    if (!isoWimPick) return;
    const pick = isoWimPick;
    const entry = pick.entries.find((e) => e.path === pick.selected) ?? pick.entries[0];
    setIsoWimPick(null);
    await importWimFromIsoEntry(pick.isoPath, entry, false);
  }, [importWimFromIsoEntry, isoWimPick]);

  const confirmIsoWimReplace = useCallback(async () => {
    if (!isoWimReplace) return;
    const pending = isoWimReplace;
    setIsoWimReplace(null);
    await importWimFromIsoEntry(pending.isoPath, pending.entry, true, pending.targetFileName);
  }, [importWimFromIsoEntry, isoWimReplace]);

  const setDefaultWim = useCallback(
    async (fileName: string) => {
      await withMenuRebuild(async () => {
        const library = await sidecar.invoke<PxeBootWimLibraryResponse>("SetPxeBootDefaultWim", { fileName });
        applyLibrary(library, { retainStatus: true });
        toast.info(
          PLUGIN_TITLE,
          `Default boot WIM: ${fileName}. PXE will auto-boot this WIM; use Refresh menu on the client after changing default.`,
        );
      });
    },
    [applyLibrary, withMenuRebuild],
  );

  const clearDefaultWim = useCallback(async () => {
    await withMenuRebuild(async () => {
      const library = await sidecar.invoke<PxeBootWimLibraryResponse>("SetPxeBootDefaultWim", { clear: true });
      applyLibrary(library, { retainStatus: true });
      toast.info(PLUGIN_TITLE, "No default WIM - clients pick from the PXE menu. Menu updates immediately.");
    });
  }, [applyLibrary, withMenuRebuild]);

  const confirmRemoveWim = useCallback(async () => {
    if (!removeTarget) return;
    setBusy(true);
    try {
      const library = await sidecar.invoke<PxeBootWimLibraryResponse>("RemovePxeBootWim", {
        fileName: removeTarget.fileName,
      });
      applyLibrary(library, { retainStatus: true });
      toast.info(PLUGIN_TITLE, `Removed ${removeTarget.fileName}.`);
      setRemoveTarget(null);
    } catch (e) {
      toast.error(PLUGIN_TITLE, e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [applyLibrary, removeTarget]);

  const openWimFolder = useCallback(async () => {
    try {
      await sidecar.invoke("OpenPxeBootWimFolder");
    } catch (e) {
      toast.error(PLUGIN_TITLE, e instanceof Error ? e.message : String(e));
    }
  }, []);

  /** Copy a script from this machine into <library>/Scripts through the sidecar (which
   * checks the #! line and fixes CRLF); resolves to the file name, or null. */
  const importFirstBootScript = useCallback(async (kind: "linux" | "windows" = "linux"): Promise<string | null> => {
    const picked = await open({
      multiple: false,
      title: kind === "windows" ? "First-boot PowerShell script" : "First-boot script",
      filters: [
        kind === "windows"
          ? { name: "PowerShell script", extensions: ["ps1"] }
          : { name: "Scripts", extensions: ["sh", "bash", "py", "pl", "rb"] },
        { name: "All files", extensions: ["*"] },
      ],
    });
    if (!picked || typeof picked !== "string") return null;
    try {
      const data = await sidecar.invoke<PxeBootTsScriptResponse>("ImportPxeBootTsScript", {
        sourcePath: picked,
        replaceExisting: true,
      });
      setTsPayload((prev) =>
        prev ? { ...prev, firstBootScripts: data.scripts, scriptsDir: data.scriptsDir ?? prev.scriptsDir } : prev,
      );
      toast.success(
        "Task sequences",
        `${data.fileName} is in the Scripts folder${data.normalized ? " (line endings fixed for Linux)" : ""}. Save to publish.`,
      );
      return data.fileName;
    } catch (e) {
      toast.error("Task sequences", e instanceof Error ? e.message : String(e));
      return null;
    }
  }, []);

  const openScriptsFolder = useCallback(async () => {
    try {
      await sidecar.invoke("OpenPxeBootTsScriptsFolder");
    } catch (e) {
      toast.error("Task sequences", e instanceof Error ? e.message : String(e));
    }
  }, []);

  const startServices = useCallback(async () => {
    setBusy(true);
    try {
      if (!(await prefetchMacAdminForPxe())) return;
      if (status?.platform === "macos" && !status?.macOsAdminCredentialCached) {
        toast.info(
          PLUGIN_TITLE,
          "Enter your administrator password - boot setup continues in the background.",
        );
      }
      if (!(await persistConfig(undefined, { skipMenuRegen: true }))) return;
      servicesVerbRef.current = "start";
      const s = await sidecar.invoke<PxeBootServiceStartResult>("StartPxeBootServices");
      // Backgrounded: the sidecar answered straight away so the rest of the app stays
      // usable. The finished status arrives as a job-finished event (see below), which
      // is what clears "Starting..." and raises the toast.
      if (isPxeBootServiceStartAck(s)) {
        setServicesStarting(true);
        return;
      }
      patchPxeBootPanelStatus(s);
      // SMB comes up with imaging services (unless the root is TCC-blocked on macOS).
      if (s.httpRunning && !data?.smbShare?.tccBlocked) {
        setSmbShareEnabled(true);
      }
      try {
        const refreshed = await sidecar.invoke<PxeBootPluginConfigResponse>("GetPxeBootPluginConfig");
        syncConfigFromResponse(refreshed);
      } catch {
        // Status patch above is enough for HTTP/TFTP dots; share badge may lag one poll.
      }
      if (s.httpRunning && s.tftpRunning) {
        toast.info(PLUGIN_TITLE, "TFTP + HTTP started.");
      } else if (s.httpRunning && s.tftpLastError) {
        toast.info(PLUGIN_TITLE, "HTTP started. TFTP was not started - see TFTP section below.");
      } else if (s.httpRunning) {
        toast.info(PLUGIN_TITLE, "HTTP started.");
      } else if (s.tftpRunning) {
        toast.info(PLUGIN_TITLE, "TFTP started.");
      } else {
        toast.info(PLUGIN_TITLE, "Services started (see status).");
      }
    } catch (e) {
      toast.error(PLUGIN_TITLE, e instanceof Error ? e.message : String(e));
      await reloadConfig();
    } finally {
      setBusy(false);
    }
  }, [data?.smbShare?.tccBlocked, persistConfig, prefetchMacAdminForPxe, reloadConfig, status?.macOsAdminCredentialCached, status?.platform, syncConfigFromResponse]);

  const toggleTftp = useCallback(
    async (enabled: boolean) => {
      setBusy(true);
      try {
        if (enabled) {
          if (!(await prefetchMacAdminForPxe())) return;
          if (status?.platform === "macos" && !status?.macOsAdminCredentialCached) {
            toast.info(
              PLUGIN_TITLE,
              "Enter your administrator password - TFTP setup continues in the background.",
            );
          }
          if (!(await persistConfig(undefined, { skipMenuRegen: true }))) return;
          const params: StartPxeBootServicesParams = { tftpOnly: true };
          const s = await sidecar.invoke<PxeBootPluginStatus>("StartPxeBootServices", params);
          patchPxeBootPanelStatus(s);
          if (s.tftpRunning) {
            toast.info(
              PLUGIN_TITLE,
              s.tftpElevated
                ? "TFTP server started (port 69 - administrator approved)."
                : "TFTP server started (port 69 - snponly.efi).",
            );
          }
        } else {
          const params: StopPxeBootServicesParams = { tftpOnly: true };
          const s = await sidecar.invoke<PxeBootPluginStatus>("StopPxeBootServices", params);
          patchPxeBootPanelStatus(s);
          toast.info(PLUGIN_TITLE, "TFTP server stopped.");
        }
      } catch (e) {
        toast.error(PLUGIN_TITLE, e instanceof Error ? e.message : String(e));
        await reloadConfig();
      } finally {
        setBusy(false);
      }
    },
    [persistConfig, prefetchMacAdminForPxe, reloadConfig, status?.macOsAdminCredentialCached, status?.platform],
  );

  const clearMacAdminCache = useCallback(async () => {
    setBusy(true);
    try {
      await sidecar.invoke("ClearMacOsAdminCredentialCache");
      await reloadConfig();
      toast.info(PLUGIN_TITLE, "Cached administrator password cleared.");
    } catch (e) {
      toast.error(PLUGIN_TITLE, e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, [reloadConfig]);

  // aria2 - the download engine. Starts on demand when a download needs it; shown
  // here with the other services so it can be seen and stopped (Craig, 2026-11-19).
  const [aria2, setAria2] = useState<Aria2PluginConfig | null>(null);
  const [aria2Busy, setAria2Busy] = useState(false);
  const loadAria2 = useCallback(async () => {
    try {
      const downloadDir = await getConfiguredDownloadBaseDir();
      const imageLibraryRoot = await getImageLibraryRoot();
      setAria2(
        await sidecar.invoke<Aria2PluginConfig>("GetAria2PluginConfig", {
          ...(downloadDir ? { downloadDir } : {}),
          ...(imageLibraryRoot ? { imageLibraryRoot } : {}),
        }),
      );
    } catch {
      /* aria2 plug-in off - the row just stays "..." */
    }
  }, []);
  useEffect(() => {
    if (!show("host")) return;
    void loadAria2();
    const id = window.setInterval(() => void loadAria2(), 5000);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadAria2]);
  const toggleAria2 = useCallback(
    async (on: boolean) => {
      setAria2Busy(true);
      try {
        if (on) {
          const downloadDir = await getConfiguredDownloadBaseDir();
          await sidecar.invoke("StartAria2Daemon", downloadDir ? { downloadDir } : {});
          toast.info(PLUGIN_TITLE, "Download engine (aria2) started.");
        } else {
          await sidecar.invoke("StopAria2Daemon");
          toast.info(PLUGIN_TITLE, "Download engine (aria2) stopped - torrent downloads pause until it starts again.");
        }
      } catch (e) {
        toast.error("aria2", e instanceof Error ? e.message : String(e));
      } finally {
        await loadAria2();
        setAria2Busy(false);
      }
    },
    [loadAria2],
  );

  const toggleHttp = useCallback(
    async (enabled: boolean) => {
      setBusy(true);
      try {
        if (enabled) {
          if (!(await persistConfig(undefined, { skipMenuRegen: true }))) return;
          const params: StartPxeBootServicesParams = { httpOnly: true };
          const s = await sidecar.invoke<PxeBootPluginStatus>("StartPxeBootServices", params);
          patchPxeBootPanelStatus(s);
          toast.info(PLUGIN_TITLE, `HTTP server started on port ${httpPort.trim()}.`);
        } else {
          const params: StopPxeBootServicesParams = { httpOnly: true };
          const s = await sidecar.invoke<PxeBootPluginStatus>("StopPxeBootServices", params);
          patchPxeBootPanelStatus(s);
          toast.info(PLUGIN_TITLE, "HTTP server stopped.");
        }
      } catch (e) {
        toast.error(PLUGIN_TITLE, e instanceof Error ? e.message : String(e));
        await reloadConfig();
      } finally {
        setBusy(false);
      }
    },
    [httpPort, reloadConfig, persistConfig],
  );

  const stopServices = useCallback(async () => {
    setBusy(true);
    try {
      const s = await sidecar.invoke<PxeBootPluginStatus>("StopPxeBootServices");
      patchPxeBootPanelStatus(s);
      toast.info(PLUGIN_TITLE, "PXE stopped.");
    } catch (e) {
      toast.error(PLUGIN_TITLE, e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, []);

  // Stop + Start with a freshly read LAN IP; the Deploy$ share and ISO mounts stay up.
  // Without `force` the sidecar holds the restart while devices are imaging and names
  // them - that opens the confirm below, which calls back with force=true.
  const restartServices = useCallback(
    async (force: boolean) => {
      setBusy(true);
      try {
        if (!(await prefetchMacAdminForPxe())) return;
        if (!(await persistConfig(undefined, { skipMenuRegen: true }))) return;
        servicesVerbRef.current = "restart";
        const params: RestartPxeBootServicesParams = force ? { force: true } : {};
        const s = await sidecar.invoke<PxeBootServiceRestartResult>("RestartPxeBootServices", params);
        if (isPxeBootServiceRestartBlocked(s)) {
          setRestartConfirm(s);
          return;
        }
        if (isPxeBootServiceStartAck(s)) {
          setServicesStarting(true);
          return;
        }
        patchPxeBootPanelStatus(s);
        if (s.httpRunning && s.tftpRunning) {
          toast.info(PLUGIN_TITLE, "TFTP + HTTP restarted.");
        } else if (s.httpRunning) {
          toast.info(PLUGIN_TITLE, "HTTP restarted. TFTP was not started - see TFTP section below.");
        } else {
          toast.info(PLUGIN_TITLE, "Services restarted (see status).");
        }
        await reloadConfig();
      } catch (e) {
        toast.error(PLUGIN_TITLE, e instanceof Error ? e.message : String(e));
        await reloadConfig();
      } finally {
        setBusy(false);
      }
    },
    [persistConfig, prefetchMacAdminForPxe, reloadConfig],
  );

  const confirmRestartServices = useCallback(async () => {
    setRestartConfirm(null);
    await restartServices(true);
  }, [restartServices]);

  // "Update Deployment Share": everything the services serve, regenerated for the
  // network as it is now - and no process touched, so safe while devices image.
  const updateShare = useCallback(async () => {
    setBusy(true);
    try {
      if (await updateDeploymentShare()) await reloadConfig();
    } finally {
      setBusy(false);
    }
  }, [reloadConfig]);

  const imagingColumns = useMemo(
    (): DataTableColumn<PxeBootImagingClient>[] => [
      {
        key: "status",
        label: "Seen",
        width: 72,
        sortValue: (r) => r.ageSeconds,
        render: (r) => (
          <span
            className="flex items-center gap-1.5"
            title={r.active ? "Pushed logs within the last 3 minutes" : `Last push ${formatAge(r.ageSeconds)} ago`}
          >
            <span
              style={{
                width: 6,
                height: 6,
                borderRadius: "50%",
                flexShrink: 0,
                background:
                  r.ageSeconds <= 45 ? "var(--green)" : r.ageSeconds <= 180 ? "var(--amber)" : "var(--text3)",
                boxShadow: r.ageSeconds <= 45 ? "0 0 4px var(--green)" : undefined,
              }}
            />
            {formatAge(r.ageSeconds)}
          </span>
        ),
      },
      {
        key: "serial",
        label: "Serial",
        width: 140,
        sortValue: (r) => r.serial,
        render: (r) => r.serial,
      },
      {
        key: "ip",
        label: "IP",
        width: 110,
        sortValue: (r) => r.ip ?? "",
        render: (r) => r.ip ?? "-",
      },
      {
        key: "model",
        label: "Model",
        width: 220,
        sortValue: (r) => `${r.make} ${r.model}`,
        render: (r) => `${r.make} ${r.model}`.trim(),
      },
      {
        key: "lastLine",
        label: "Last activity",
        render: (r) => (
          <span className="block max-w-[420px] truncate" title={r.lastLine}>
            {r.lastLine}
          </span>
        ),
      },
    ],
    [],
  );

  const wimColumns = useMemo((): DataTableColumn<PxeBootWimEntry>[] => {
    const hasDefault = wims.some((w) => w.isDefault);
    return [
      {
        key: "default",
        label: "Default",
        width: 72,
        sortValue: (r) => (r.isDefault ? 0 : hasDefault ? 1 : 2),
        render: (r) => (
          <input
            type="radio"
            name="pxe-default-wim"
            checked={r.isDefault}
            disabled={busy || !!menuRebuildMessage}
            title="Default - boots this WIM via wimboot at PXE"
            onChange={() => void setDefaultWim(r.fileName)}
          />
        ),
      },
      {
        key: "fileName",
        label: "Boot WIM",
        sortValue: (r) => r.fileName,
        render: (r) => (
          <span style={r.isDefault ? { color: "var(--accent2)" } : undefined}>{r.fileName}</span>
        ),
      },
      {
        key: "size",
        label: "Size",
        width: 88,
        sortValue: (r) => r.sizeBytes,
        render: (r) => formatFileSize(r.sizeBytes),
      },
      {
        key: "modified",
        label: "Modified",
        width: 148,
        sortValue: (r) => r.modifiedAt ?? "",
        render: (r) => formatModified(r.modifiedAt),
      },
      {
        key: "actions",
        label: "",
        width: 148,
        mono: false,
        render: (r) => (
          <div className="flex gap-2">
            <button className="btn" type="button" disabled={busy} onClick={() => void importWim({ replaceFileName: r.fileName })}>
              Replace
            </button>
            <button className="btn" type="button" disabled={busy} onClick={() => setRemoveTarget(r)}>
              Remove
            </button>
          </div>
        ),
      },
    ];
  }, [busy, importWim, setDefaultWim, wims]);

  const router = status?.router;
  const lanIp = status?.lanIp;
  const bootServerIp = router?.option66 ?? (lanIp ?? "<host IP>");
  const smbShareName = data?.smbShare?.shareName ?? "Deploy$";
  // The share is genuinely live only when the toggle is on AND the backend reports an
  // active share (Get-AppPxeBootImageLibraryShareStatus). Drives the dot + badge.
  const smbActive = smbShareEnabled && !!data?.smbShare?.active;
  const smbSharePath = data?.smbShare?.path ?? "<ISO & driver root>";
  const smbShareUnc = lanIp
    ? `\\\\${lanIp}\\${smbShareName}`
    : data?.smbShare?.unc ?? `\\\\<host>\\${smbShareName}`;
  const smbShareTooltip = `${smbShareName} - hidden, read-only, shared when imaging services start.\n${smbSharePath} -> ${smbShareUnc}\nThe deploy client maps it as Z: (WIMs\\, Drivers\\<model>)${
    data?.smbShare?.authUser ? `. Auth: ${data.smbShare.authDomain ?? "WORKGROUP"}\\${data.smbShare.authUser}` : ""
  }`;
  const tftpBootFiles = status?.tftpBootFiles ?? [];
  /** Saved Option 67 path - local form state, then config/status (never router poll alone). */
  const bootFileName =
    tftpBootFile ||
    data?.config?.tftpBootFile ||
    status?.tftpBootFile ||
    BOOT_FILE_NAME;
  const hasLanIp = Boolean(lanIp);

  const onTftpBootFileChange = useCallback((next: string) => {
    setTftpBootFile(next);
  }, []);

  const dirtyFieldOutline = useCallback(
    (key: keyof PxeHostFormSnapshot): CSSProperties | undefined =>
      hostFieldDirty(key) ? { outline: "1px solid var(--amber)", outlineOffset: "1px" } : undefined,
    [hostFieldDirty],
  );

  const dirtyLabelStyle = useCallback(
    (key: keyof PxeHostFormSnapshot): CSSProperties => ({
      color: hostFieldDirty(key) ? "var(--amber)" : "var(--text3)",
    }),
    [hostFieldDirty],
  );

  const headerDetails: MaybeInfoTipRow[] = [
    { label: "Mode", value: "Field PXE from this laptop" },
    !!status?.platform && { label: "Platform", value: status.platform },
    !!status?.defaultBootWim && { label: "Default", value: status.defaultBootWim },
    { label: "PXE", value: status?.running ? "active" : "stopped" },
  ];

  // Verbs go to the console shell (Action menu, right-click, toolbar), not to a
  // panel header. Service lifecycle belongs to Netboot, which owns the services;
  // other nodes only consume what those services produce.
  const showHost = show("host");
  // Three states, not two: "No LAN IP" is only true once the sidecar has
  // answered. Before that it is waiting, or it failed - and a failed call used
  // to read as "no IP found", which sent people checking cables.
  const lanIpText = !status
    ? configError
      ? `Sidecar error - ${configError}`
      : "Waiting for sidecar..."
    : status.lanIp
      ? `LAN ${status.lanIp}`
      : "No LAN IP";
  const running = Boolean(status?.running);
  const consoleActions = useMemo<ConsoleNodeActions>(
    () => ({
      items: showHost
        ? [
            { label: "Credentials...", disabled: busy || loading, onSelect: () => setCredentialsOpen(true) },
            SEP,
            {
              // servicesStarting: the start is running in a child process, so the call
              // has already returned - the menu must not read as idle until it lands.
              label:
                servicesStarting && servicesVerbRef.current !== "restart"
                  ? "Starting..."
                  : busy
                    ? "Working..."
                    : "Start Services",
              disabled: busy || servicesStarting || loading || !hasLanIp,
              onSelect: () => void startServices(),
            },
            {
              label: "Stop Services",
              disabled: busy || servicesStarting || loading || !running,
              onSelect: () => void stopServices(),
            },
            {
              // Stop + Start with a freshly read LAN IP. Share and ISO mounts stay up;
              // a device still booting fails, an apply already on Z:\ carries on.
              label: servicesStarting && servicesVerbRef.current === "restart" ? "Restarting..." : "Restart Services",
              disabled: busy || servicesStarting || loading || !running || !hasLanIp,
              onSelect: () => void restartServices(false),
            },
            SEP,
            {
              // MDT's verb. Everything the services serve, regenerated for the network as
              // it is now, with no process touched - safe while devices are imaging.
              label: "Update Deployment Share",
              disabled: busy || servicesStarting || loading,
              onSelect: () => void updateShare(),
            },
          ]
        : [],
      refresh: reloadConfig,
      status: lanIpText,
    }),
    [
      showHost,
      busy,
      servicesStarting,
      loading,
      hasLanIp,
      running,
      startServices,
      stopServices,
      restartServices,
      updateShare,
      reloadConfig,
      lanIpText,
    ],
  );
  useConsoleActions(consoleActions);

  return (
    <>
      <PanelShell
        title={title ?? PLUGIN_TITLE}
        subtitle={
          !status ? (
            <span style={{ color: configError ? "var(--red)" : "var(--text3)" }}>{lanIpText}</span>
          ) : status.lanIp ? (
            <span>LAN {status.lanIp}</span>
          ) : (
            <span style={{ color: "var(--amber)" }}>No LAN IP</span>
          )
        }
        details={headerDetails}
      >
        <div className="flex min-h-0 flex-1 flex-col gap-4 p-4">
          {loading && (
            <p className="text-[12px]" style={{ color: "var(--text2)" }}>
              Loading Netboot status...
            </p>
          )}

          {(data || !loading) && (
            <>
              {show("host") && (
              <section
                className={solo ? (hasLanIp ? "" : "rounded-sm border p-3") : "rounded-sm border p-3"}
                style={
                  solo
                    ? hasLanIp
                      ? undefined
                      : { borderColor: "var(--amber)" }
                    : {
                        borderColor: hasLanIp ? "var(--accent2)" : "var(--amber)",
                        background: "var(--surface2)",
                      }
                }
              >
                {!solo && (
                <button
                  type="button"
                  className="flex w-full items-center gap-2 text-left"
                  aria-expanded={pxeHostExpanded}
                  onClick={() => setPxeHostExpanded((open) => !open)}
                >
                  <h3 className="mono text-[10px] font-medium uppercase tracking-wider" style={{ color: "var(--text3)" }}>
                    PXE on this host
                  </h3>
                  {!pxeHostExpanded ? (
                    <span className="ml-auto flex shrink-0 items-center gap-3">
                      {hostFormDirty ? (
                        <span className="mono text-[10px]" style={{ color: "var(--amber)" }}>
                          unsaved changes
                        </span>
                      ) : null}
                      <SessionDot
                        label="HTTP"
                        state={serviceDotState(!!status?.httpRunning)}
                        message={status?.httpRunning ? "running" : "stopped"}
                      />
                      <SessionDot
                        label="TFTP"
                        state={serviceDotState(!!status?.tftpRunning)}
                        message={status?.tftpRunning ? "running" : "stopped"}
                      />
                      <SessionDot
                        label="SMB"
                        state={serviceDotState(smbActive)}
                        message={smbActive ? `shared (${smbShareName})` : "off"}
                      />
                    </span>
                  ) : null}
                </button>
                )}
                {pxeHostExpanded ? (
                  <>
                {!hasLanIp && (
                  <p className="mb-3 text-[12px] leading-snug" style={{ color: "var(--amber)" }}>
                    {!status
                      ? configError
                        ? `The sidecar did not answer: ${configError}`
                        : "Waiting for the sidecar to report adapters..."
                      : (status.lanIpHint ??
                        (adapters.length > 0
                          ? "Pick the HTTP IP binding below - the default route is not a usable PXE address."
                          : "No usable IPv4 - plug in Ethernet and wait for DHCP. PXE needs a real LAN address."))}
                  </p>
                )}

                {/* One outlined block per service, apart from the others (Craig, 2026-11-19):
                    name ...... switch  state, then that service's options under it. */}
                <div className="flex max-w-[44rem] flex-col gap-3">
                  <div className="netboot-block">
                    <ServiceHeader label="TFTP" running={!!status?.tftpRunning} disabled={busy || loading} onToggle={(on) => void toggleTftp(on)} />
                    <div className="netboot-fields">
                      <span className="netboot-label" style={dirtyLabelStyle("tftpMode")}>Mode</span>
                      <select
                        className="input-box mono h-[26px] text-[11px]"
                        style={dirtyFieldOutline("tftpMode")}
                        value={tftpMode}
                        disabled={busy || loading}
                        title="Router DHCP: site DHCP serves options 66/67. ProxyDHCP: Hyper-V / isolated lab on an external vSwitch or bridged NIC (Default Switch VMs will not PXE boot). Standalone: this host runs DHCP."
                        onChange={(e) => onTftpModeChange(e.target.value as "router" | "standalone" | "proxy")}
                      >
                        <option value="router">Router DHCP</option>
                        <option value="standalone">Standalone</option>
                        <option value="proxy">ProxyDHCP</option>
                      </select>
                      <span className="netboot-label">Option 66</span>
                      <span className="flex items-center gap-2">
                        <span className="mono text-[11px]" style={{ color: hasLanIp ? "var(--purple)" : "var(--amber)" }}>{bootServerIp}</span>
                        <button type="button" className="btn ml-auto py-0.5 text-[10px]" disabled={!hasLanIp || busy} onClick={() => void copyFieldValue("Option 66", bootServerIp)}>Copy</button>
                      </span>
                      <span className="netboot-label" style={dirtyLabelStyle("tftpBootFile")}>Option 67</span>
                      <span className="mono flex items-center gap-2 text-[11px]" style={{ color: "var(--accent2)" }}>
                        {tftpBootFiles.length > 0 ? (
                          <select
                            className="mono max-w-full text-[11px]"
                            style={dirtyFieldOutline("tftpBootFile")}
                            value={bootFileName}
                            disabled={busy || loading || !!menuRebuildMessage}
                            onChange={(e) => onTftpBootFileChange(e.target.value)}
                          >
                            {tftpBootFiles.map((entry) => (
                              <option key={entry.preset ? `preset-${entry.fileName}` : entry.fileName} value={entry.fileName}>
                                {entry.displayLabel ?? entry.fileName}
                                {!entry.preset && entry.missing ? " (missing)" : ""}
                              </option>
                            ))}
                          </select>
                        ) : (
                          bootFileName
                        )}
                        <button type="button" className="btn ml-auto py-0.5 text-[10px]" disabled={busy || !!menuRebuildMessage} onClick={() => void copyFieldValue("Option 67", bootFileName)}>Copy</button>
                      </span>
                      {status?.platform === "macos" && (<>
                        <span
                          className="netboot-label"
                          style={dirtyLabelStyle("tftpAdminCreds")}
                          title="TFTP serves port 69, which needs this Mac's administrator. Taken from the vault - no prompt."
                        >
                          Admin credential
                        </span>
                        <select
                          className="input-box h-[26px] text-[11px]"
                          style={dirtyFieldOutline("tftpAdminCreds")}
                          value={tftpAdminCreds}
                          disabled={busy || loading}
                          onChange={(e) => setTftpAdminCreds(e.target.value)}
                        >
                          <option value="">Local machine admin (local-machine/admin)</option>
                          {vaultSecrets
                          .filter((v) => (v.userName ?? "").trim() !== "")
                          .map((v) => (
                            <option key={v.name} value={`vault:${v.name}`}>
                              {v.label || v.name} | {v.userName}
                            </option>
                          ))}
                        {tftpAdminCreds.startsWith("vault:") && !vaultSecrets.some((v) => `vault:${v.name}` === tftpAdminCreds) ? (
                          <option value={tftpAdminCreds}>{tftpAdminCreds.slice(6)} (not in the vault)</option>
                        ) : null}
                        </select>
                      </>)}
                      {status?.platform === "windows" && (<>
                        <span className="netboot-label" style={dirtyLabelStyle("tftpd64Path")}>Tftpd64 path</span>
                        <input
                          className="input-box mono text-[11px]"
                          style={dirtyFieldOutline("tftpd64Path")}
                          placeholder="C:\Program Files\Tftpd64\Tftpd64.exe"
                          value={tftpd64Path}
                          disabled={busy || loading}
                          onChange={(e) => onTftpd64PathChange(e.target.value)}
                        />
                      </>)}
                    </div>
                    {!status?.tftpRunning && (status?.tftpLastError || status?.tftpPort69KillCommand) && (
                      <div
                        className="rounded border px-2 py-1.5 text-[11px] leading-snug"
                        style={{ borderColor: "var(--amber)", background: "var(--surface)" }}
                      >
                        <p style={{ color: "var(--amber)" }}>
                          {status.tftpPort69KillCommand ||
                          /already in use/i.test(status.tftpLastError ?? "")
                            ? "Port 69 already in use."
                            : /not granted|cancelled/i.test(status.tftpLastError ?? "")
                              ? "Administrator permission was not granted."
                              : "TFTP could not start."}
                        </p>
                        {(status.tftpPort69KillCommand || status.tftpElevatedCommand) && (
                          <button
                            type="button"
                            className="btn mt-1.5 py-0.5 text-[10px]"
                            disabled={busy || !!menuRebuildMessage}
                            onClick={() =>
                              void copyFieldValue(
                                status.tftpPort69KillCommand ? "TFTP kill commands" : "TFTP command",
                                status.tftpPort69KillCommand ?? status.tftpElevatedCommand!,
                              )
                            }
                          >
                            {status.tftpPort69KillCommand ? "Copy kill commands" : "Copy sudo command"}
                          </button>
                        )}
                      </div>
                    )}
                    {status?.platform === "macos" &&
                      !status?.macOsAdminCredentialCached &&
                      status?.localMachineCredentialConfigured && (
                      <div className="px-0.5 text-[10px]" style={{ color: "var(--text3)" }}>
                        Local administrator saved in Infrastructure credentials - loads automatically
                        when TFTP starts, or use Load session in that dialog.
                      </div>
                    )}
                    {status?.platform === "macos" && status?.macOsAdminCredentialCached && (
                      <div className="flex flex-wrap items-center gap-2 px-0.5 text-[10px]" style={{ color: "var(--text3)" }}>
                        <span>macOS admin password cached in memory for this session.</span>
                        <button
                          type="button"
                          className="btn py-0.5 text-[10px]"
                          disabled={busy || !!menuRebuildMessage}
                          onClick={() => void clearMacAdminCache()}
                        >
                          Forget password
                        </button>
                      </div>
                    )}
                  </div>

                  <div className="netboot-block">
                    <ServiceHeader label="HTTP" running={!!status?.httpRunning} disabled={busy || loading} onToggle={(on) => void toggleHttp(on)} />
                    <div className="netboot-fields">
                      <span className="netboot-label" style={dirtyLabelStyle("interfaceId")}>IP binding</span>
                      <select
                        className="input-box mono h-[26px] text-[11px]"
                        style={dirtyFieldOutline("interfaceId")}
                        value={interfaceId}
                        disabled={busy || loading}
                        onChange={(e) => onInterfaceIdChange(e.target.value)}
                      >
                        {adapters.length === 0 ? (
                          <option value="" disabled>
                            {status ? "No usable IPv4 adapters" : "Waiting for sidecar..."}
                          </option>
                        ) : (
                          <>
                            <option value="">Default route adapter</option>
                            {adapters.map((a) => (
                              <option key={a.id} value={a.id}>
                                {a.description || a.name} ({a.ipv4.join(", ")})
                              </option>
                            ))}
                          </>
                        )}
                      </select>
                      <span className="netboot-label" style={dirtyLabelStyle("httpPort")}>Port</span>
                      <input
                        className="input-box mono h-[26px] text-[11px] leading-none"
                        style={dirtyFieldOutline("httpPort")}
                        value={httpPort}
                        disabled={busy || loading}
                        onChange={(e) => onHttpPortChange(e.target.value)}
                      />
                      {hasLanIp && status?.httpUrl ? (<>
                        <span className="netboot-label">URL</span>
                        <span className="mono text-[11px]" style={{ color: "var(--text3)" }}>{status.httpUrl}</span>
                      </>) : null}
                    </div>
                    {!status?.httpRunning && (status?.httpLastError || status?.httpPortKillCommand) && (
                      <div
                        className="rounded border px-2 py-1.5 text-[11px] leading-snug"
                        style={{ borderColor: "var(--amber)", background: "var(--surface)" }}
                      >
                        <p style={{ color: "var(--amber)" }}>
                          {status.httpPortKillCommand ||
                          /already in use/i.test(status.httpLastError ?? "")
                            ? `Port ${httpPort.trim() || "8080"} already in use.`
                            : status.httpLastError ?? "HTTP could not start."}
                        </p>
                        {status.httpPortKillCommand && (
                          <button
                            type="button"
                            className="btn mt-1.5 py-0.5 text-[10px]"
                            disabled={busy || !!menuRebuildMessage}
                            onClick={() => void copyFieldValue("HTTP kill commands", status.httpPortKillCommand!)}
                          >
                            Copy kill commands
                          </button>
                        )}
                      </div>
                    )}
                    {status?.tftpRunning && !status?.httpRunning && !status?.httpLastError && !status?.httpPortKillCommand && (
                      <div
                        className="rounded border px-2 py-1.5 text-[11px] leading-snug"
                        style={{ borderColor: "var(--amber)", background: "var(--surface)" }}
                      >
                        <p style={{ color: "var(--amber)" }}>
                          HTTP is off - clients cannot load the local boot menu. Turn HTTP on before booting.
                        </p>
                      </div>
                    )}
                  </div>

                  <div className="netboot-block">
                    <ServiceHeader label="SMB" running={smbActive} checked={smbShareEnabled} runningText="shared" stoppedText="off"
                      dirty={hostFieldDirty("smbShareEnabled")} title={smbShareTooltip} disabled={busy || loading} onToggle={(on) => onSmbShareEnabledChange(on)} />
                    <div className="netboot-fields">
                      <span className="netboot-label">Share</span>
                      <span className="mono text-[11px]" style={{ color: "var(--text2)" }}>{smbShareUnc}</span>
                      <span className="netboot-label">Folder</span>
                      <span className="mono text-[11px] break-all" style={{ color: "var(--text3)" }}>{smbSharePath}</span>
                      <span className="netboot-label">Access</span>
                      <span className="mono text-[11px]" style={{ color: "var(--text3)" }}>hidden, read-only{data?.smbShare?.authUser ? ` | ${data.smbShare.authDomain ?? "WORKGROUP"}\\${data.smbShare.authUser}` : ""}</span>
                      <span
                        className="netboot-label"
                        style={dirtyLabelStyle("overlayCreds")}
                        title="The account a booted client uses to open the share. Generated = a hidden throwaway account this app creates."
                      >
                        Client credential
                      </span>
                      <select
                        className="input-box h-[26px] text-[11px]"
                        style={dirtyFieldOutline("overlayCreds")}
                        value={overlayCreds}
                        disabled={busy || loading}
                        onChange={(e) => setOverlayCreds(e.target.value)}
                      >
                        <option value="throwaway">Generated account (recommended)</option>
                        {vaultSecrets
                          .filter((v) => (v.userName ?? "").trim() !== "")
                          .map((v) => (
                            <option key={v.name} value={`vault:${v.name}`}>
                              {v.label || v.name} | {v.userName}
                            </option>
                          ))}
                        {overlayCreds.startsWith("vault:") && !vaultSecrets.some((v) => `vault:${v.name}` === overlayCreds) ? (
                          <option value={overlayCreds}>{overlayCreds.slice(6)} (not in the vault)</option>
                        ) : null}
                      </select>
                    </div>
                    {smbShareEnabled && (data?.smbShare?.tccBlocked || data?.smbShare?.error) && (
                      <div
                        className="rounded border px-2 py-1.5 text-[11px] leading-snug"
                        style={{ borderColor: "var(--amber)", background: "var(--surface)" }}
                      >
                        <p style={{ color: "var(--amber)" }}>
                          {data?.smbShare?.tccBlocked ? "! " : null}
                          {data?.smbShare?.guidance || data?.smbShare?.error}
                        </p>
                        {data?.smbShare?.tccBlocked && (
                          <>
                            <p className="mt-1" style={{ color: "var(--text3)" }}>
                              Easiest fix: keep the root under ~/Public. To insist on this folder, grant
                              Full Disk Access to <span className="mono">/usr/sbin/smbd</span> (the share
                              is served by smbd, not this app), then Start Imaging Services again.
                            </p>
                            <button
                              type="button"
                              className="btn mt-1.5 py-0.5 text-[10px]"
                              disabled={busy || !!menuRebuildMessage}
                              onClick={() => void openFullDiskAccessForSmbd()}
                            >
                              Open Full Disk Access + reveal smbd
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="netboot-block">
                    <ServiceHeader label="Downloads (aria2)" running={!!aria2?.daemonRunning} disabled={aria2Busy || !aria2} onToggle={(on) => void toggleAria2(on)} />
                    <div className="netboot-fields">
                      <span className="netboot-label">RPC port</span>
                      <span className="mono text-[11px]" style={{ color: "var(--text2)" }}>{aria2?.rpcPort ?? "..."}</span>
                      <span className="netboot-label">Starts</span>
                      <span className="text-[11px]" style={{ color: "var(--text3)" }}>
                        {aria2 && !aria2.binary?.ready ? "on demand (installs on first download)" : "on demand, when a download needs it"}
                      </span>
                    </div>
                  </div>

                  {hostFormDirty ? (
                    <div
                      className="rounded border px-2 py-2"
                      style={{ borderColor: "var(--amber)", background: "var(--surface)" }}
                    >
                      <p className="text-[11px] leading-snug" style={{ color: "var(--amber)" }}>
                        Unsaved: {dirtyHostSummary}. Apply once to rebuild PXE menus and refresh scope values.
                      </p>
                      <div className="mt-2 flex flex-wrap gap-2">
                        <button
                          type="button"
                          className="btn btn-primary py-0.5 text-[11px]"
                          disabled={busy || loading || !!menuRebuildMessage}
                          onClick={() => void applyHostFormChanges()}
                        >
                          Apply changes
                        </button>
                        <button
                          type="button"
                          className="btn py-0.5 text-[11px]"
                          disabled={busy || loading || !!menuRebuildMessage}
                          onClick={cancelHostFormChanges}
                        >
                          Cancel changes
                        </button>
                      </div>
                    </div>
                  ) : null}
                </div>
                  </>
                ) : null}
              </section>
              )}

              {show("pxeLog") && (
              <section className="rounded-sm border p-3" style={{ borderColor: "var(--border)", background: "var(--surface2)" }}>
                {!solo && (
                <button
                  type="button"
                  className="flex w-full items-center gap-2 text-left"
                  aria-expanded={logExpanded}
                  onClick={() => setLogExpanded((open) => !open)}
                >
                  <h3 className="mono text-[10px] font-medium uppercase tracking-wider" style={{ color: "var(--text3)" }}>
                    PXE activity log
                  </h3>
                  <span className="mono ml-auto flex shrink-0 items-center gap-2 text-[10px]" style={{ color: "var(--text3)" }}>
                    {logExpanded ? (
                      <SessionDot label="live" state={serviceDotState(true)} message="updating every 3s" />
                    ) : (
                      "TFTP requests"
                    )}
                  </span>
                </button>
                )}
                {logExpanded ? (
                  <div className="mt-3">
                    <div className="mb-2 flex items-center gap-2">
                      <p className="text-[11px]" style={{ color: "var(--text3)" }}>
                        Live TFTP requests from dnsmasq - which client fetched which boot file. Last{" "}
                        {logTail?.lines?.length ?? 0} lines.
                      </p>
                      <button
                        type="button"
                        className="btn ml-auto py-0.5 text-[10px]"
                        disabled={logLoading}
                        onClick={() => void refreshLog()}
                      >
                        {logLoading ? "Refreshing..." : "Refresh"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger py-0.5 text-[10px]"
                        disabled={!logTail?.available || (logTail?.lines?.length ?? 0) === 0}
                        title="Truncate the dnsmasq/TFTP activity log on this host"
                        onClick={() => void clearPxeLog()}
                      >
                        Clear log
                      </button>
                    </div>
                    <div className="rounded border" style={{ borderColor: "var(--border)", background: "#05080d" }}>
                      <div
                        className="flex items-center justify-between gap-2 border-b px-3 py-2 text-[10px] uppercase tracking-wide"
                        style={{ borderColor: "var(--border)", color: "var(--text3)" }}
                      >
                        <span>TFTP log</span>
                        {logTail?.path ? (
                          <span className="mono truncate normal-case" style={{ color: "var(--text3)" }}>
                            {logTail.path}
                          </span>
                        ) : null}
                      </div>
                      <pre
                        ref={logTailRef}
                        className="max-h-[280px] min-h-[160px] overflow-auto p-3 text-[11px] leading-relaxed"
                        style={{ color: "#b7f7c4", whiteSpace: "pre-wrap", wordBreak: "break-word" }}
                      >
                        {logTail && logTail.available
                          ? logTail.lines.length > 0
                            ? logTail.lines.join("\n")
                            : "(log file is empty - start TFTP, then PXE-boot a client)"
                          : '(no TFTP log yet - start TFTP under "PXE on this host")'}
                      </pre>
                    </div>
                  </div>
                ) : null}
              </section>
              )}

              {show("imagingClients") && (
              <section className="rounded-sm border p-3" style={{ borderColor: "var(--border)", background: "var(--surface2)" }}>
                {!solo && (
                <button
                  type="button"
                  className="flex w-full items-center gap-2 text-left"
                  aria-expanded={imagingExpanded}
                  onClick={() => setImagingExpanded((open) => !open)}
                >
                  <h3 className="mono text-[10px] font-medium uppercase tracking-wider" style={{ color: "var(--text3)" }}>
                    Imaging clients
                  </h3>
                  <span className="mono ml-auto flex shrink-0 items-center gap-2 text-[10px]" style={{ color: "var(--text3)" }}>
                    {imagingExpanded ? (
                      <SessionDot label="live" state={serviceDotState(true)} message="updating every 5s" />
                    ) : (status?.imagingClientsActive ?? 0) > 0 ? (
                      <span style={{ color: "var(--green)" }}>{status?.imagingClientsActive} imaging</span>
                    ) : (
                      "device logs"
                    )}
                  </span>
                </button>
                )}
                {imagingExpanded ? (
                  <div className="mt-3">
                    <div className="mb-2 flex items-center gap-2">
                      <p className="text-[11px]" style={{ color: "var(--text3)" }}>
                        Devices running a deploy client push their deployment log here live - select one to tail it.
                      </p>
                      <button
                        type="button"
                        className="btn ml-auto py-0.5 text-[10px]"
                        disabled={imagingLoading}
                        onClick={() => void refreshImagingClients()}
                      >
                        {imagingLoading ? "Refreshing..." : "Refresh"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger py-0.5 text-[10px]"
                        disabled={(imagingClients?.length ?? 0) === 0}
                        title="Remove all stored imaging logs on this host"
                        onClick={() => void clearImagingLogs()}
                      >
                        Clear
                      </button>
                    </div>
                    {(imagingClients?.length ?? 0) === 0 ? (
                      <p className="px-1 py-4 text-center text-[12px]" style={{ color: "var(--text3)" }}>
                        No imaging clients yet - devices appear here once a client starts logging.
                      </p>
                    ) : (
                      <DataTable
                        columns={imagingColumns}
                        rows={imagingClients ?? []}
                        rowKey={(r) => r.serial}
                        selectedId={imagingSelected}
                        onRowClick={(r) => {
                          setImagingLog(null);
                          setImagingSelected((current) => (current === r.serial ? null : r.serial));
                        }}
                      />
                    )}
                    {imagingSelected ? (
                      <div className="mt-3 rounded border" style={{ borderColor: "var(--border)", background: "#05080d" }}>
                        <div
                          className="flex items-center justify-between gap-2 border-b px-3 py-2 text-[10px] uppercase tracking-wide"
                          style={{ borderColor: "var(--border)", color: "var(--text3)" }}
                        >
                          <span>Imaging log</span>
                          <span className="mono truncate normal-case" style={{ color: "var(--text3)" }}>
                            {imagingSelected}
                          </span>
                        </div>
                        <pre
                          key={imagingSelected}
                          ref={imagingLogRef}
                          className="max-h-[280px] min-h-[120px] overflow-auto p-3 text-[11px] leading-relaxed"
                          style={{ color: "#b7f7c4", whiteSpace: "pre-wrap", wordBreak: "break-word" }}
                        >
                          {imagingLog
                            ? imagingLog.available
                              ? imagingLog.lines.length > 0
                                ? imagingLog.lines.join("\n")
                                : "(log is empty)"
                              : "(no log stored for this device)"
                            : "Loading..."}
                        </pre>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </section>
              )}

              {show("httpFetches") && (
              <section className="rounded-sm border p-3" style={{ borderColor: "var(--border)", background: "var(--surface2)" }}>
                <button
                  type="button"
                  className="flex w-full items-center gap-2 text-left"
                  aria-expanded={httpFetchExpanded}
                  onClick={() => setHttpFetchExpanded((open) => !open)}
                >
                  <h3 className="mono text-[10px] font-medium uppercase tracking-wider" style={{ color: "var(--text3)" }}>
                    HTTP fetches
                  </h3>
                  <span className="mono ml-auto flex shrink-0 items-center gap-2 text-[10px]" style={{ color: "var(--text3)" }}>
                    {httpFetchExpanded ? (
                      <SessionDot label="live" state={serviceDotState(true)} message="updating every 5s" />
                    ) : (
                      "server access log"
                    )}
                  </span>
                </button>
                {httpFetchExpanded ? (
                  <div className="mt-3">
                    <p className="mb-2 text-[11px]" style={{ color: "var(--text3)" }}>
                      What booting clients fetched from this host (Caddy access log) - boot files, overlay, WIMs and log pushes, newest last, like the other logs.
                    </p>
                    {!httpFetches || !httpFetches.available || httpFetches.rows.length === 0 ? (
                      <p className="px-1 py-4 text-center text-[12px]" style={{ color: "var(--text3)" }}>
                        {httpFetches && !httpFetches.available
                          ? "No access log yet - it appears once imaging services have served a request."
                          : "No requests in the log tail yet."}
                      </p>
                    ) : (
                      <div ref={httpFetchesRef} className="max-h-[280px] overflow-auto rounded border" style={{ borderColor: "var(--border)", background: "#05080d" }}>
                        <table className="mono w-full text-[11px]" style={{ borderCollapse: "collapse" }}>
                          <tbody>
                            {[...httpFetches.rows].reverse().map((r, i) => (
                              <tr key={`${r.time}-${i}`} style={{ borderBottom: "1px solid var(--border)" }}>
                                <td className="px-2 py-1 whitespace-nowrap" style={{ color: "var(--text3)" }}>{r.time}</td>
                                <td className="px-2 py-1 whitespace-nowrap" style={{ color: "var(--text2)" }}>{r.ip}</td>
                                <td className="px-2 py-1 whitespace-nowrap" style={{ color: "var(--text3)" }}>{r.method}</td>
                                <td className="max-w-[380px] truncate px-2 py-1" style={{ color: "var(--text1)" }} title={r.uri}>{r.uri}</td>
                                <td
                                  className="px-2 py-1 text-right whitespace-nowrap"
                                  style={{ color: r.status < 400 ? "var(--green)" : r.status < 500 ? "var(--amber)" : "var(--red)" }}
                                >
                                  {r.status}
                                </td>
                                <td className="px-2 py-1 text-right whitespace-nowrap" style={{ color: "var(--text3)" }}>
                                  {r.size >= 1048576 ? `${(r.size / 1048576).toFixed(1)} MB` : r.size >= 1024 ? `${Math.round(r.size / 1024)} KB` : `${r.size} B`}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                ) : null}
              </section>
              )}

              {show("bootImages") && (
              <section className="rounded-sm border p-3" style={{ borderColor: "var(--border)", background: "var(--surface2)" }}>
                <h3 className="mono mb-2 text-[10px] font-medium uppercase tracking-wider" style={{ color: "var(--text3)" }}>
                  Boot WIMs
                </h3>
                <div className="mb-3 flex items-center gap-2 text-[12px]">
                  <input
                    type="radio"
                    name="pxe-default-wim"
                    checked={!wims.some((w) => w.isDefault)}
                    disabled={busy || !!menuRebuildMessage || wims.length === 0}
                    onChange={() => void clearDefaultWim()}
                  />
                  <span style={{ color: "var(--text2)" }}>No default</span>
                </div>
                <div className="mb-3 flex flex-wrap gap-2">
                  <button className="btn" type="button" disabled={busy || loading} onClick={() => void importWim()}>
                    Add WIM...
                  </button>
                  <button className="btn" type="button" disabled={busy || loading} onClick={() => void extractWimFromIso()}>
                    Extract WIM from ISO...
                  </button>
                  <button className="btn" type="button" disabled={loading} onClick={() => void openWimFolder()}>
                    Open WIM folder
                  </button>
                </div>
                <div className="mb-2 flex flex-wrap items-center gap-2 text-[12px]">
                  <span className="mono text-[10px] uppercase tracking-wider" style={{ color: "var(--text3)" }}>
                    Branding for
                  </span>
                  <select
                    className="input-box mono h-[26px] text-[11px]"
                    value={brandingWim}
                    onChange={(e) => setBrandingWim(e.target.value)}
                    title="Header, panel colours and background shown while a device deploys. A boot image inherits anything it does not set itself."
                  >
                    <option value="">All boot images</option>
                    {wims.map((w) => (
                      <option key={w.fileName} value={w.fileName}>
                        {w.fileName}
                      </option>
                    ))}
                  </select>
                  {brandingWim ? (
                    <span className="text-[11px]" style={{ color: "var(--text3)" }}>
                      Unset rows follow All boot images.
                    </span>
                  ) : null}
                </div>
                <div
                  className="mb-3 flex flex-wrap items-center gap-2 rounded-sm border px-2 py-1.5 text-[12px]"
                  style={{ borderColor: brandingWim && branding?.overrides?.background ? "var(--accent2)" : "var(--border)" }}
                >
                  <span className="mono text-[10px] uppercase tracking-wider" style={{ color: "var(--text3)" }}>
                    Background
                  </span>
                  {brandingWim && !branding?.overrides?.background ? <InheritedTag /> : null}
                  <span style={{ color: "var(--text2)" }}>
                    {branding?.winpeBackground?.custom
                      ? `Custom (${Math.max(1, Math.round((branding.winpeBackground.sizeBytes ?? 0) / 1024))} KB)`
                      : branding?.winpeBackground?.present
                        ? "Default (ships with the app)"
                        : "None"}
                  </span>
                  <button className="btn ml-auto" type="button" onClick={() => void pickWinpeBackground()}>
                    {branding?.winpeBackground?.present ? "Replace..." : "Set background..."}
                  </button>
                  {brandingWim ? (
                    branding?.overrides?.background ? (
                      <button className="btn" type="button" onClick={() => void clearWinpeBackground()}>
                        Use global
                      </button>
                    ) : null
                  ) : branding?.winpeBackground?.custom ? (
                    <button className="btn" type="button" onClick={() => void clearWinpeBackground()}>
                      Use default
                    </button>
                  ) : null}
                </div>
                <div
                  className="mb-3 flex flex-wrap items-center gap-2 rounded-sm border px-2 py-1.5 text-[12px]"
                  style={{ borderColor: "var(--border)" }}
                >
                  <span className="mono text-[10px] uppercase tracking-wider" style={{ color: "var(--text3)" }}>
                    Header
                  </span>
                  {brandingWim && !branding?.overrides?.title ? <InheritedTag /> : null}
                  <input
                    className="input-box h-[26px] flex-1 text-[12px]"
                    placeholder={
                      brandingWim
                        ? "Blank follows All boot images"
                        : "Shown above the deploy stages - blank uses the product name"
                    }
                    value={deployTitle}
                    maxLength={60}
                    spellCheck={false}
                    onChange={(e) => setDeployTitle(e.target.value)}
                    onBlur={() => {
                      if ((branding?.deployTitle ?? "") !== deployTitle) void saveDeployTitle(deployTitle);
                    }}
                  />
                </div>
                <div
                  className="mb-3 flex flex-wrap items-center gap-2 rounded-sm border px-2 py-1.5 text-[12px]"
                  style={{ borderColor: "var(--border)" }}
                >
                  <span className="mono text-[10px] uppercase tracking-wider" style={{ color: "var(--text3)" }}>
                    Panel colours
                  </span>
                  {brandingWim && !branding?.overrides?.colors ? <InheritedTag /> : null}
                  <label className="flex items-center gap-1" style={{ color: "var(--text2)" }} title="Highlight for the running stage and title rule">
                    Accent
                    <input
                      type="color"
                      value={uiAccent || "#4FC3F7"}
                      onChange={(e) => setUiAccent(e.target.value)}
                      onBlur={() => void saveUiColors(uiAccent, uiPanel)}
                      style={{ width: 34, height: 22, padding: 0, border: "1px solid var(--border)", background: "transparent" }}
                    />
                  </label>
                  <label className="flex items-center gap-1" style={{ color: "var(--text2)" }} title="Background of the status panel window">
                    Panel
                    <input
                      type="color"
                      value={uiPanel || "#101626"}
                      onChange={(e) => setUiPanel(e.target.value)}
                      onBlur={() => void saveUiColors(uiAccent, uiPanel)}
                      style={{ width: 34, height: 22, padding: 0, border: "1px solid var(--border)", background: "transparent" }}
                    />
                  </label>
                  <span style={{ color: "var(--text3)" }}>
                    {branding?.uiAccent || branding?.uiPanel ? "Custom" : "Built-in scheme"}
                  </span>
                  {(brandingWim ? branding?.overrides?.colors : branding?.uiAccent || branding?.uiPanel) ? (
                    <button className="btn ml-auto" type="button" onClick={() => void saveUiColors("", "")}>
                      {brandingWim ? "Use global" : "Reset"}
                    </button>
                  ) : null}
                </div>
                {wims.length === 0 ? (
                  <p className="text-[12px]" style={{ color: "var(--text2)" }}>
                    No boot WIMs - use Add WIM... to import one.
                  </p>
                ) : (
                  <DataTable columns={wimColumns} rows={wims} rowKey={(r) => r.fileName} />
                )}
              </section>
              )}

              {show("taskSequences") && (
              <section className="rounded-sm border p-3" style={{ borderColor: "var(--border)", background: "var(--surface2)" }}>
                {!solo && (
                <button
                  type="button"
                  className="flex w-full items-center gap-2 text-left"
                  aria-expanded={tsExpanded}
                  onClick={() => setTsExpanded((open) => !open)}
                >
                  <h3 className="mono text-[10px] font-medium uppercase tracking-wider" style={{ color: "var(--text3)" }}>
                    Task sequences
                  </h3>
                  <span className="mono ml-auto shrink-0 text-[10px]" style={{ color: "var(--text3)" }}>
                    {tsPayload
                      ? `${tsPayload.publishedFiles.length} published`
                      : "first-boot unattends"}
                  </span>
                </button>
                )}
                {tsExpanded ? (
                  <div className="mt-3">
                    <div className="mb-3 flex items-center gap-2">
                      <p
                        className="text-[11px]"
                        style={{ color: "var(--text3)" }}
                        title={
                          "Published to TaskSequences/ in the deploy share - pick one in the deploy client's Task Sequence menu. " +
                          "{{SERIAL}} and the connect credentials fill on the device at deploy time, so no secrets are stored here."
                        }
                      >
                        Named first-boot setups the deploy client can apply after imaging.
                      </p>
                      <label
                        className="mono ml-auto flex items-center gap-1.5 text-[10px] uppercase tracking-wider"
                        style={{ color: "var(--text3)" }}
                        title="Preselected in the deploy client's Task Sequence menu at Connect - set one for touch-free deployments. The tech can still change it on the device."
                      >
                        Default at boot
                        <select
                          className="input-box mono h-[24px] normal-case tracking-normal text-[10px]"
                          value={tsDefaultId}
                          onChange={(e) => setTsDefaultId(e.target.value)}
                        >
                          <option value="">(none - clean OOBE)</option>
                          {(tsEdit ?? [])
                            .filter((s) => s.enabled)
                            .map((s) => (
                              <option key={s.id} value={s.id}>
                                {s.name}
                              </option>
                            ))}
                          {tsDefaultId && !(tsEdit ?? []).some((s) => s.enabled && s.id === tsDefaultId) ? (
                            <option value={tsDefaultId}>{tsDefaultId} (not published)</option>
                          ) : null}
                        </select>
                      </label>
                      <button
                        type="button"
                        className="btn py-0.5 text-[10px]"
                        disabled={!tsDirty || tsSaving || Boolean(tsValidationError)}
                        title={tsValidationError ?? undefined}
                        onClick={() => void saveTaskSequences()}
                      >
                        {tsSaving ? "Saving..." : "Save & publish"}
                      </button>

                    </div>
                    {(tsEdit ?? []).map((seq) => {
                      // What "published" means depends on what the sequence compiles to: an
                      // unattend.xml, a d-i preseed (<id>.cfg) or a Subiquity autoinstall
                      // (the sidecar lists that as <id>.autoinstall). Checking only .xml left
                      // every Linux sequence reading "pending save" for good (seen 2026-09-06).
                      const publishedName =
                        tsPlatform(seq) === "ubuntu"
                          ? `${seq.id}.autoinstall`
                          : tsPlatform(seq) === "debian"
                            ? `${seq.id}.cfg`
                            : `${seq.id}.xml`;
                      const published = tsPayload?.publishedFiles.includes(publishedName) ?? false;
                      const selected = tsSelectedId === seq.id;
                      return (
                        <div
                          key={seq.id}
                          className="mb-2 rounded border"
                          style={{ borderColor: "var(--border)", background: "var(--surface)" }}
                        >
                          <div className="flex items-center gap-2 px-2 py-1.5">
                            <input
                              type="checkbox"
                              checked={seq.enabled}
                              title={seq.enabled ? "Published on save" : "Not published"}
                              onChange={(e) =>
                                setTsEdit((prev) =>
                                  (prev ?? []).map((s) => (s.id === seq.id ? { ...s, enabled: e.target.checked } : s)),
                                )
                              }
                            />
                            {selected ? (
                              <input
                                className="input-box mono h-[24px] flex-1 text-[12px]"
                                value={seq.name}
                                spellCheck={false}
                                onChange={(e) =>
                                  setTsEdit((prev) =>
                                    (prev ?? []).map((s) => (s.id === seq.id ? { ...s, name: e.target.value } : s)),
                                  )
                                }
                              />
                            ) : (
                              <button
                                type="button"
                                className="flex flex-1 items-center gap-2 text-left text-[12px]"
                                onClick={() => setTsSelectedId(seq.id)}
                              >
                                <span>{seq.name}</span>
                              </button>
                            )}
                            <span className="mono text-[10px]" style={{ color: "var(--text3)" }}>
                              {tsIsLinux(seq)
                                ? TS_PLATFORM_LABELS[tsPlatform(seq)]
                                : TS_KIND_LABELS[seq.kind] ?? seq.kind}
                            </span>
                            <span
                              className="mono text-[10px]"
                              style={{ color: published ? "var(--green)" : "var(--text3)" }}
                            >
                              {published ? "published" : seq.enabled ? "pending save" : "off"}
                            </span>
                            <button
                              type="button"
                              className="mono text-[10px]"
                              style={{ color: "var(--text3)" }}
                              title={selected ? "Collapse" : "Edit fields"}
                              onClick={() => setTsSelectedId(selected ? null : seq.id)}
                            >
                              {selected ? "v" : ">"}
                            </button>
                            <button
                              type="button"
                              className="btn px-1.5 py-0 text-[10px]"
                              title="Duplicate this sequence (a copy you can rename and edit)"
                              disabled={(tsEdit?.length ?? 0) >= 8}
                              onClick={() => {
                                const id = `custom-${Date.now().toString(36)}`;
                                setTsEdit((prev) => {
                                  const src = (prev ?? []).find((s) => s.id === seq.id);
                                  if (!src) return prev ?? [];
                                  const copy = {
                                    ...structuredClone(src),
                                    id,
                                    name: `${src.name} (copy)`,
                                    enabled: false,
                                  };
                                  return [...(prev ?? []), copy];
                                });
                                setTsSelectedId(id);
                              }}
                            >
                              Duplicate
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger px-1.5 py-0 text-[10px]"
                              title="Remove this sequence (applies on Save & publish)"
                              onClick={() =>
                                setTsEdit((prev) => (prev ?? []).filter((s) => s.id !== seq.id))
                              }
                            >
                              x
                            </button>
                          </div>
                          {selected ? (
                            <div
                              className="grid grid-cols-[140px_1fr] items-center gap-x-3 gap-y-1.5 border-t px-3 py-2"
                              style={{ borderColor: "var(--border)" }}
                            >
                              {!tsIsLinux(seq) ? (<>
                              <label className="text-[11px]" style={{ color: "var(--text2)" }}>
                                Role
                              </label>
                              <select
                                className="input-box mono h-[26px] text-[11px]"
                                value={seq.kind}
                                onChange={(e) => {
                                  const kind = e.target.value;
                                  const roleDefaults = tsPayload?.roleDefaults ?? {};
                                  setTsEdit((prev) =>
                                    (prev ?? []).map((s) => {
                                      if (s.id !== seq.id) return s;
                                      const fields = { ...s.fields };
                                      // Empty key publishes the role default; swap only a
                                      // value that still equals the other role's default
                                      // (defaults come from the sidecar's GSV catalog).
                                      const oldDefault = s.kind === "server" ? roleDefaults.server : roleDefaults.client;
                                      if (oldDefault && fields.productKey === oldDefault) fields.productKey = "";
                                      return { ...s, kind, fields };
                                    }),
                                  );
                                }}
                              >
                                <option value="client">Client</option>
                                <option value="server">Server</option>
                              </select>
                              </>) : null}
                              {!tsIsLinux(seq) ? (<>
                              <label
                                className="text-[11px]"
                                style={{ color: "var(--text2)" }}
                                title="The install.wim this sequence deploys. Blank leaves the choice to whoever is standing at the device."
                              >
                                Windows image
                              </label>
                              <div className="flex items-center gap-1.5">
                                <select
                                  className="input-box mono h-[26px] flex-1 text-[11px]"
                                  value={seq.image ? `${seq.image.sourceId}||${seq.image.index}` : ""}
                                  onChange={(e) => {
                                    const raw = e.target.value;
                                    setTsEdit((prev) =>
                                      (prev ?? []).map((s) => {
                                        if (s.id !== seq.id) return s;
                                        if (!raw) {
                                          const { image: _drop, ...rest } = s;
                                          return rest as PxeBootTaskSequence;
                                        }
                                        const cut = raw.lastIndexOf("||");
                                        const sourceId = raw.slice(0, cut);
                                        const index = Number(raw.slice(cut + 2)) || 1;
                                        const entry = installImages.find((x) => x.id === sourceId);
                                        const img = entry?.images.find((i) => i.index === index);
                                        return {
                                          ...s,
                                          image: { sourceId, index, editionName: img?.name ?? "" },
                                        };
                                      }),
                                    );
                                  }}
                                >
                                  <option value="">(chosen at the device)</option>
                                  {installImages.map((entry) =>
                                    entry.imagesKnown && entry.images.length > 0 ? (
                                      <optgroup key={entry.id} label={entry.label}>
                                        {entry.images.map((img) => (
                                          <option key={`${entry.id}||${img.index}`} value={`${entry.id}||${img.index}`}>
                                            {img.name || img.edition || `Image ${img.index}`} (index {img.index})
                                          </option>
                                        ))}
                                      </optgroup>
                                    ) : (
                                      <option key={entry.id} value="" disabled>
                                        {entry.label} - editions not read yet
                                      </option>
                                    ),
                                  )}
                                  {seq.image &&
                                  !installImages.some(
                                    (x) =>
                                      x.id === seq.image?.sourceId &&
                                      x.images.some((i) => i.index === seq.image?.index),
                                  ) ? (
                                    <option value={`${seq.image.sourceId}||${seq.image.index}`}>
                                      {seq.image.editionName || `Index ${seq.image.index}`} (media offline)
                                    </option>
                                  ) : null}
                                </select>
                                {installImages.some((e) => !e.imagesKnown) ? (
                                  <button
                                    type="button"
                                    className="btn px-1.5 py-0 text-[10px]"
                                    disabled={installImagesBusy}
                                    title="Mount each ISO once and read its editions (cached afterwards)."
                                    onClick={() => void readInstallImageEditions()}
                                  >
                                    {installImagesBusy ? "Reading..." : "Read editions"}
                                  </button>
                                ) : null}
                              </div>
                              <span />
                              <label className="flex items-center gap-1.5 text-[11px]">
                                <input
                                  type="checkbox"
                                  checked={Boolean(seq.fields.joinDomain) || tsJoinOptIn.has(seq.id)}
                                  onChange={(e) => {
                                    const on = e.target.checked;
                                    setTsJoinOptIn((prev) => {
                                      const next = new Set(prev);
                                      if (on) next.add(seq.id);
                                      else next.delete(seq.id);
                                      return next;
                                    });
                                    if (!on) {
                                      // Turning it off clears the whole section rather than
                                      // leaving a half-configured join behind.
                                      setTsEdit((prev) =>
                                        (prev ?? []).map((s) =>
                                          s.id === seq.id
                                            ? { ...s, fields: { ...s.fields, joinDomain: "", machineOu: "", joinCredential: "" } }
                                            : s,
                                        ),
                                      );
                                    }
                                  }}
                                />
                                Join a domain
                              </label>
                                </>) : null}
                              {tsFieldOrder(tsPlatform(seq))
                                .filter((key) => tsIsLinux(seq)
                                  || key in seq.fields
                                  || ["registeredOrg", "registeredOwner", "userLocale", "inputLocale", "timeZone"].includes(key))
                                .filter((key) => {
                                  // Every Windows-only rule below is skipped for a
                                  // preseed, which has no join and no static-IP block.
                                  if (tsIsLinux(seq)) {
                                    const fromVault = seq.fields.userSource === "vault";
                                    if (key === "userVaultSecret") return fromVault;
                                    if (["username", "userFullName", "userPassword"].includes(key)) return !fromVault;
                                    if (key === "runScriptUrl") {
                                      const file = seq.fields.runScriptFile ?? "";
                                      return file === "url" || (!file && Boolean(seq.fields.runScriptUrl));
                                    }
                                    return true;
                                  }
                                  const joining = Boolean(seq.fields.joinDomain) || tsJoinOptIn.has(seq.id);
                                  if (["ipCidr", "gateway", "dns1"].includes(key))
                                    return seq.fields.network === "static";
                                  if (["joinDomain", "joinCredential", "machineOu"].includes(key)) return joining;
                                  return true;
                                })
                                .map((key) => {
                                const setField = (value: string) =>
                                  setTsEdit((prev) =>
                                    (prev ?? []).map((s) =>
                                      s.id === seq.id ? { ...s, fields: { ...s.fields, [key]: value } } : s,
                                    ),
                                  );
                                return (
                                  <Fragment key={key}>
                                    <label
                                      className="text-[11px]"
                                      style={{ color: "var(--text2)" }}
                                      title={
                                        key === "joinCredential"
                                          ? "Join credentials are filled in on the device at deploy time, or taken from a stored credential when one is selected - never written into the published file."
                                          : key === "computerName"
                                            ? "Free text. {{SERIAL}} fills on the device at deploy time."
                                            : undefined
                                      }
                                    >
                                      {tsFieldLabel(tsPlatform(seq), key)}
                                    </label>
                                    {tsIsLinux(seq) && key === "linuxInstaller" ? (
                                      <select
                                        className="input-box mono h-[26px] text-[11px]"
                                        value={seq.fields[key] ?? ""}
                                        title="Which PXE menu entry offers this sequence. Any = every Debian entry. Installers are added under Operating Systems > Linux network installers."
                                        onChange={(e) => setField(e.target.value)}
                                      >
                                        <option value="">Any {TS_PLATFORM_LABELS[tsPlatform(seq)]} installer on the menu</option>
                                        {tsLinuxInstallers.filter((r) => (r.platform ?? "debian") === tsPlatform(seq)).map((r) => (
                                          <option key={r.id} value={r.id}>
                                            {r.label} {r.arch}
                                            {r.ready ? "" : " - not added yet"}
                                          </option>
                                        ))}
                                        {seq.fields[key] && !tsLinuxInstallers.some((r) => r.id === seq.fields[key]) ? (
                                          <option value={seq.fields[key]}>{seq.fields[key]} (not in the catalog)</option>
                                        ) : null}
                                      </select>
                                    ) : tsIsLinux(seq) && key === "userVaultSecret" ? (
                                      <div className="flex items-center gap-1.5">
                                        <select
                                          className="input-box mono h-[26px] flex-1 text-[11px]"
                                          style={tsFieldOutline(seq.id, key)}
                                          value={seq.fields[key] ?? ""}
                                          title="The credential's login becomes the user (lower-cased, letters, digits, - and _), its full name the display name, and its password is hashed at publish. Nothing in clear reaches the share."
                                          onChange={(e) => setField(e.target.value)}
                                        >
                                          <option value="">Choose a vault credential...</option>
                                          {vaultSecrets.map((s) => (
                                            <option key={s.name} value={s.name}>
                                              {s.label || s.name}
                                              {s.userName ? ` - ${s.userName}` : ""}
                                            </option>
                                          ))}
                                          {seq.fields[key] && !vaultSecrets.some((s) => s.name === seq.fields[key]) ? (
                                            <option value={seq.fields[key]}>{seq.fields[key]} (not in the vault)</option>
                                          ) : null}
                                        </select>
                                        <button
                                          type="button"
                                          className="btn px-1.5 py-0 text-[10px]"
                                          title="Add a credential (user + password) to the vault, or pick one - it becomes this sequence's first user"
                                          onClick={() => setVaultEditor({ open: true, seqId: seq.id, target: "debianUser" })}
                                        >
                                          Vault...
                                        </button>
                                      </div>
                                    ) : tsIsLinux(seq) && key === "userPassword" ? (
                                      <input
                                        className="input-box mono h-[26px] text-[11px]"
                                        type="password"
                                        value={seq.fields[key] ?? ""}
                                        autoComplete="new-password"
                                        placeholder={
                                          seq.fields.userPasswordCrypted
                                            ? "password set - type a new one to replace it"
                                            : "hashed (crypt SHA-512) on save; blank = the installer asks"
                                        }
                                        title="Hashed on save and never stored or published in clear. Leave blank to keep the current hash."
                                        onChange={(e) => setField(e.target.value)}
                                      />
                                    ) : tsIsLinux(seq) && key === "runScriptFile" ? (
                                      <div className="flex items-center gap-1.5">
                                        <select
                                          className="input-box mono h-[26px] flex-1 text-[11px]"
                                          value={seq.fields[key] ?? (seq.fields.runScriptUrl ? "url" : "")}
                                          title={`Runs once at first boot through a one-shot systemd unit, as root, with the network up. Library scripts live in ${tsPayload?.scriptsDir ?? "<library>/Scripts"} and are served by Netboot's HTTP at /Scripts/.`}
                                          onChange={(e) => setField(e.target.value)}
                                        >
                                          <option value="">(none)</option>
                                          {(tsPayload?.firstBootScripts ?? [])
                                            .filter((f) => !/\.ps1$/i.test(f))
                                            .map((f) => (
                                              <option key={f} value={f}>
                                                {f} - from the library
                                              </option>
                                            ))}
                                          <option value="url">Custom URL...</option>
                                          {seq.fields[key] && seq.fields[key] !== "url" && !(tsPayload?.firstBootScripts ?? []).includes(seq.fields[key]) ? (
                                            <option value={seq.fields[key]}>{seq.fields[key]} (missing from the library)</option>
                                          ) : null}
                                        </select>
                                        <button
                                          type="button"
                                          className="btn px-1.5 py-0 text-[10px]"
                                          title="Copy a script from this machine into the Scripts folder and select it here. It needs a #! first line; CRLF line endings are fixed on the way in."
                                          onClick={() =>
                                            void importFirstBootScript().then((name) => {
                                              if (name) setField(name);
                                            })
                                          }
                                        >
                                          Add...
                                        </button>
                                        <button
                                          type="button"
                                          className="btn px-1.5 py-0 text-[10px]"
                                          title={`Open ${tsPayload?.scriptsDir ?? "the Scripts folder"} in the file manager`}
                                          onClick={() => void openScriptsFolder()}
                                        >
                                          Folder
                                        </button>
                                      </div>
                                    ) : tsIsLinux(seq) && key === "runScriptUrl" ? (
                                      <input
                                        className="input-box mono h-[26px] text-[11px]"
                                        value={seq.fields[key] ?? ""}
                                        spellCheck={false}
                                        placeholder="http://... - fetched by the installer at the end of the install"
                                        onChange={(e) => setField(e.target.value.trim())}
                                      />
                                    ) : tsIsLinux(seq) && key === "packages" ? (
                                      (() => {
                                        // The text is the record; the picker only appends known names and
                                        // the chips only remove, so nothing is typed that the archive has not got.
                                        const current = (seq.fields[key] ?? "").split(/\s+/).filter(Boolean);
                                        const picks = TS_LINUX_PACKAGE_PICKS.filter(
                                          (p) => !p.platforms || p.platforms.includes(tsPlatform(seq)),
                                        );
                                        const groups = picks.map((p) => p.group).filter((g, i, all) => all.indexOf(g) === i);
                                        const addPick = (value: string) => {
                                          const add = value.split(/\s+/).filter((n) => n && !current.includes(n));
                                          if (add.length > 0) setField([...current, ...add].join(" "));
                                        };
                                        return (
                                          <div className="flex flex-col gap-1">
                                            <div className="flex items-center gap-1.5">
                                              <input
                                                className="input-box mono h-[26px] flex-1 text-[11px]"
                                                value={seq.fields[key] ?? ""}
                                                spellCheck={false}
                                                placeholder="space-separated package names, or pick from the list"
                                                title="Installed from the distro's archive at the end of the install. A name the release's repositories do not have fails the package step, so prefer the list."
                                                onChange={(e) => setField(e.target.value)}
                                              />
                                              <select
                                                className="input-box mono h-[26px] w-[200px] text-[11px]"
                                                value=""
                                                title="Known packages for this platform - a pick is added to the list"
                                                onChange={(e) => addPick(e.target.value)}
                                              >
                                                <option value="">Add a known package...</option>
                                                {groups.map((g) => (
                                                  <optgroup key={g} label={g}>
                                                    {picks
                                                      .filter((p) => p.group === g)
                                                      .map((p) => (
                                                        <option
                                                          key={p.value}
                                                          value={p.value}
                                                          disabled={p.value.split(/\s+/).every((n) => current.includes(n))}
                                                        >
                                                          {p.label}
                                                        </option>
                                                      ))}
                                                  </optgroup>
                                                ))}
                                              </select>
                                            </div>
                                            {current.length > 0 ? (
                                              <span className="flex flex-wrap items-center gap-1 text-[10px]" style={{ color: "var(--text3)" }}>
                                                Click to remove:
                                                {current.map((n) => (
                                                  <button
                                                    key={n}
                                                    type="button"
                                                    className="btn px-1 py-0 text-[10px]"
                                                    title={`Remove ${n} from the list`}
                                                    onClick={() => setField(current.filter((x) => x !== n).join(" "))}
                                                  >
                                                    {n}
                                                  </button>
                                                ))}
                                              </span>
                                            ) : null}
                                          </div>
                                        );
                                      })()
                                    ) : tsIsLinux(seq) && TS_DEBIAN_FIELD_OPTIONS[key] ? (
                                      <select
                                        className="input-box mono h-[26px] text-[11px]"
                                        value={seq.fields[key] ?? ""}
                                        onChange={(e) => setField(e.target.value)}
                                      >
                                        {TS_DEBIAN_FIELD_OPTIONS[key].map((o) => (
                                          <option key={o.value} value={o.value}>
                                            {o.label}
                                          </option>
                                        ))}
                                        {seq.fields[key] && !TS_DEBIAN_FIELD_OPTIONS[key].some((o) => o.value === seq.fields[key]) ? (
                                          <option value={seq.fields[key]}>{seq.fields[key]} (custom)</option>
                                        ) : null}
                                      </select>
                                    ) : key === "computerName" ? (
                                      <input
                                        className="input-box mono h-[26px] text-[11px]"
                                        value={seq.fields[key]}
                                        spellCheck={false}
                                        placeholder="{{SERIAL}}"
                                        title="Free text. {{SERIAL}} fills on the device from the BIOS serial (15-character NetBIOS limit applies)."
                                        onChange={(e) => setField(e.target.value)}
                                      />
                                    ) : key === "productKey" ? (
                                      <>
                                        <input
                                          className="input-box mono h-[26px] text-[11px]"
                                          value={seq.fields[key]}
                                          spellCheck={false}
                                          list={`pk-${seq.id}`}
                                          placeholder="blank = unlicensed / eval self-converts"
                                          title={
                                            "Leave blank for an evaluation image - the conversion step licenses it, and a key here would make Setup reject the answer file. " +
                                            "Otherwise type your MAK or retail key, or pick a GVLK suggestion. WDK does not KMS-activate."
                                          }
                                          onChange={(e) => setField(e.target.value.trim())}
                                        />
                                        <datalist id={`pk-${seq.id}`}>
                                          {(tsPayload?.kmsKeyOptions ?? [])
                                            .filter((o) =>
                                              seq.kind === "server" ? /server/i.test(o.label) : !/server/i.test(o.label),
                                            )
                                            .map((o) => (
                                              <option key={o.key} value={o.key}>
                                                {o.label}
                                              </option>
                                            ))}
                                        </datalist>
                                      </>
                                    ) : key === "network" ? (
                                      <select
                                        className="input-box mono h-[26px] text-[11px]"
                                        value={seq.fields[key]}
                                        onChange={(e) => setField(e.target.value)}
                                      >
                                        <option value="dhcp">DHCP</option>
                                        <option value="static">Static IP</option>
                                      </select>
                                    ) : key === "joinCredential" ? (
                                      <div className="flex flex-col gap-1">
                                        <div className="flex items-center gap-1.5">
                                          <select
                                            className="input-box mono h-[26px] flex-1 text-[11px]"
                                            value={seq.fields[key]}
                                            onChange={(e) => setField(e.target.value)}
                                          >
                                            <option value="">Fill at deploy time</option>
                                            {vaultSecrets.length > 0 ? (
                                              <optgroup label="From the vault">
                                                {vaultSecrets.map((s) => (
                                                  <option key={`vault:${s.name}`} value={`vault:${s.name}`}>
                                                    {s.label || s.name}
                                                    {s.userName ? ` - ${s.userName}` : ""}
                                                  </option>
                                                ))}
                                              </optgroup>
                                            ) : null}
                                            {(tsPayload?.credentialOptions ?? []).length > 0 ? (
                                              <optgroup label="Credential store">
                                                {(tsPayload?.credentialOptions ?? []).map((c) => (
                                                  <option key={c.id} value={c.id}>
                                                    {c.label}
                                                    {c.loginName ? ` (${c.loginName})` : ""}
                                                  </option>
                                                ))}
                                              </optgroup>
                                            ) : null}
                                          </select>
                                          <button
                                            type="button"
                                            className="btn px-1.5 py-0 text-[10px]"
                                            title="Add, replace or delete secrets in the vault"
                                            onClick={() => setVaultEditor({ open: true, seqId: seq.id, target: "join" })}
                                          >
                                            Vault...
                                          </button>
                                        </div>
                                        <span className="text-[10px]" style={{ color: "var(--text3)" }}>
                                          {seq.fields[key]
                                            ? "Resolved when the sequence is published; the password is written into the unattend on the share."
                                            : "Nothing is stored: the tokens stay literal and the device fills them from whoever starts the deployment."}
                                        </span>
                                      </div>
                                    ) : key === "joinDomain" ? (
                                      (() => {
                                        // Suggestions come from this host's DNS search suffixes;
                                        // "verified" means the domain publishes the AD
                                        // domain-controller SRV record.
                                        const suggestions = tsPayload?.joinDomainSuggestions ?? [];
                                        return (
                                          <div className="flex flex-col gap-1">
                                            <input
                                              className="input-box mono h-[26px] text-[11px]"
                                              value={seq.fields[key]}
                                              spellCheck={false}
                                              list={`join-domains-${seq.id}`}
                                              placeholder="corp.example.com"
                                              title="The domain to join. Suggestions come from this machine's DNS."
                                              onChange={(e) => setField(e.target.value)}
                                            />
                                            <datalist id={`join-domains-${seq.id}`}>
                                              {suggestions.map((s) => (
                                                <option key={s.domain} value={s.domain} />
                                              ))}
                                            </datalist>
                                            {suggestions.length > 0 && !seq.fields[key] ? (
                                              <span className="flex flex-wrap items-center gap-1 text-[10px]" style={{ color: "var(--text3)" }}>
                                                From DNS:
                                                {suggestions.slice(0, 3).map((s) => (
                                                  <button
                                                    key={s.domain}
                                                    type="button"
                                                    className="btn px-1 py-0 text-[10px]"
                                                    title={
                                                      s.verified
                                                        ? "Publishes the Active Directory domain-controller SRV record"
                                                        : "A DNS search suffix on this machine - no AD domain-controller record found"
                                                    }
                                                    onClick={() => setField(s.domain)}
                                                  >
                                                    {s.domain}
                                                    {s.verified ? " (AD)" : ""}
                                                  </button>
                                                ))}
                                              </span>
                                            ) : null}
                                          </div>
                                        );
                                      })()
                                    ) : key === "machineOu" ? (
                                      <input
                                        className="input-box mono h-[26px] text-[11px]"
                                        value={seq.fields[key]}
                                        spellCheck={false}
                                        disabled={!seq.fields.joinDomain}
                                        placeholder="OU=Workstations,DC=corp,DC=example,DC=com"
                                        title="Where the computer object lands. Blank uses the domain's default Computers container."
                                        onChange={(e) => setField(e.target.value)}
                                      />
                                    ) : key === "dns1" ? (
                                      (() => {
                                        const values = [seq.fields.dns1 ?? "", seq.fields.dns2 ?? "", seq.fields.dns3 ?? ""];
                                        const nonEmpty = values.filter((v) => v.trim()).length;
                                        const visible = Math.min(3, Math.max(1, tsDnsVisible[seq.id] ?? nonEmpty));
                                        const setDns = (list: string[]) =>
                                          setTsEdit((prev) =>
                                            (prev ?? []).map((s) =>
                                              s.id === seq.id
                                                ? {
                                                    ...s,
                                                    fields: {
                                                      ...s.fields,
                                                      dns1: list[0] ?? "",
                                                      dns2: list[1] ?? "",
                                                      dns3: list[2] ?? "",
                                                    },
                                                  }
                                                : s,
                                            ),
                                          );
                                        return (
                                          <div className="flex flex-col gap-1">
                                            {Array.from({ length: visible }, (_, i) => (
                                              <div key={i} className="flex items-center gap-1">
                                                <input
                                                  className="input-box mono h-[26px] flex-1 text-[11px]"
                                                  style={tsFieldOutline(seq.id, `dns${i + 1}`)}
                                                  value={values[i]}
                                                  spellCheck={false}
                                                  placeholder={i === 0 ? "10.x.x.x (required)" : "10.x.x.x"}
                                                  onChange={(e) => {
                                                    const next = [...values];
                                                    next[i] = e.target.value;
                                                    setDns(next);
                                                  }}
                                                />
                                                {visible > 1 ? (
                                                  <button
                                                    type="button"
                                                    className="mono px-1 text-[12px]"
                                                    style={{ color: "var(--text3)" }}
                                                    title="Remove this DNS server"
                                                    onClick={() => {
                                                      const next = values.filter((_, j) => j !== i);
                                                      while (next.length < 3) next.push("");
                                                      setDns(next);
                                                      setTsDnsVisible((prev) => ({ ...prev, [seq.id]: visible - 1 }));
                                                    }}
                                                  >
                                                    -
                                                  </button>
                                                ) : null}
                                                {i === visible - 1 && visible < 3 ? (
                                                  <button
                                                    type="button"
                                                    className="mono px-1 text-[12px]"
                                                    style={{ color: "var(--text3)" }}
                                                    title="Add another DNS server"
                                                    onClick={() =>
                                                      setTsDnsVisible((prev) => ({ ...prev, [seq.id]: visible + 1 }))
                                                    }
                                                  >
                                                    +
                                                  </button>
                                                ) : null}
                                              </div>
                                            ))}
                                          </div>
                                        );
                                      })()
                                    ) : (
                                      <input
                                        className="input-box mono h-[26px] text-[11px]"
                                        style={tsFieldOutline(seq.id, key)}
                                        value={seq.fields[key] ?? ""}
                                        spellCheck={false}
                                        placeholder={
                                          key === "registeredOrg" || key === "registeredOwner"
                                            ? "optional"
                                            : key === "userLocale"
                                              ? `blank = ${tsPayload?.regionalDefaults?.userLocale ?? "host"}`
                                              : key === "inputLocale"
                                                ? `blank = ${tsPayload?.regionalDefaults?.inputLocale ?? "host"}`
                                                : key === "timeZone"
                                                  ? `blank = ${tsPayload?.regionalDefaults?.timeZone ?? "host"}`
                                                  : undefined
                                        }
                                        onChange={(e) => setField(e.target.value)}
                                      />
                                    )}
                                  </Fragment>
                                );
                              })}
                              {!tsIsLinux(seq) && seq.kind !== "server" ? (<>
                              <label className="text-[11px]" style={{ color: "var(--text2)" }}>
                                Win 11 requirements
                              </label>
                              <label className="flex items-center gap-1.5 text-[11px]">
                                <input
                                  type="checkbox"
                                  checked={seq.fields.win11Bypass === "1"}
                                  onChange={(e) =>
                                    setTsEdit((prev) =>
                                      (prev ?? []).map((s) =>
                                        s.id === seq.id
                                          ? { ...s, fields: { ...s.fields, win11Bypass: e.target.checked ? "1" : "" } }
                                          : s,
                                      ),
                                    )
                                  }
                                />
                                Bypass TPM / Secure Boot / RAM / CPU (VMs, older hardware)
                              </label>
                              </>) : null}
                              {!tsIsLinux(seq) ? (<>
                              <label className="text-[11px]" style={{ color: "var(--text2)" }}>
                                OOBE screens
                              </label>
                              <div className="flex flex-col gap-0.5">
                                {(
                                  [
                                    ["oobeHideEula", "Skip the EULA page"],
                                    ["oobeHideOnline", "Skip Microsoft-account screens"],
                                    ["oobeExpress", "Use express settings (skip the privacy prompts)"],
                                    ["oobeHideWireless", "Skip wireless setup"],
                                    ["oobeHideOemReg", "Skip OEM registration"],
                                  ] as const
                                ).map(([k, label]) => (
                                  <label key={k} className="flex items-center gap-1.5 text-[11px]">
                                    <input
                                      type="checkbox"
                                      checked={seq.fields[k] !== "0"}
                                      onChange={(e) =>
                                        setTsEdit((prev) =>
                                          (prev ?? []).map((s) =>
                                            s.id === seq.id
                                              ? { ...s, fields: { ...s.fields, [k]: e.target.checked ? "1" : "0" } }
                                              : s,
                                          ),
                                        )
                                      }
                                    />
                                    {label}
                                  </label>
                                ))}
                              </div>
                              </>) : null}
                              <label className="text-[11px]" style={{ color: "var(--text2)" }}>
                                After first-boot setup
                              </label>
                              <div className="flex items-center gap-1.5">
                                <select
                                  className="input-box h-[24px] text-[11px]"
                                  value={seq.fields.firstBootAction || "restart"}
                                  onChange={(e) =>
                                    setTsEdit((prev) =>
                                      (prev ?? []).map((s) =>
                                        s.id === seq.id
                                          ? { ...s, fields: { ...s.fields, firstBootAction: e.target.value } }
                                          : s,
                                      ),
                                    )
                                  }
                                >
                                  <option value="restart">Restart</option>
                                  <option value="signout">Sign out</option>
                                  <option value="shutdown">Shut down</option>
                                  <option value="none">Nothing</option>
                                </select>
                                <span className="text-[10px]" style={{ color: "var(--text3)" }}>
                                  Runs once the first-boot steps (and eval conversion) finish. A restart is what makes the eval-to-licensed conversion take effect.
                                </span>
                              </div>
                            </div>
                          ) : null}
                          {selected && seq.fields.joinDomain && /education\.vic\.gov\.au$/i.test(seq.fields.joinDomain) ? (
                            <div className="border-t px-3 py-2" style={{ borderColor: "var(--border)" }}>
                              <div className="mb-1.5 flex items-center gap-2">
                                <span className="mono text-[10px] uppercase tracking-wider" style={{ color: "var(--text3)" }}>
                                  Admin groups
                                </span>
                                <select
                                  className="input-box mono ml-auto h-[24px] text-[10px]"
                                  value=""
                                  title="Added to local Administrators at first boot"
                                  onChange={(e) => {
                                    const g = e.target.value;
                                    if (!g) return;
                                    setTsEdit((prev) =>
                                      (prev ?? []).map((s) =>
                                        s.id === seq.id && !(s.adminGroups ?? []).includes(g)
                                          ? { ...s, adminGroups: [...(s.adminGroups ?? []), g] }
                                          : s,
                                      ),
                                    );
                                  }}
                                >
                                  <option value="">+ add group...</option>
                                  {(tsPayload?.adminGroupOptions ?? [])
                                    .filter((g) => !(seq.adminGroups ?? []).includes(g))
                                    .map((g) => (
                                      <option key={g} value={g}>
                                        {g}
                                      </option>
                                    ))}
                                </select>
                              </div>
                              {(seq.adminGroups ?? []).length === 0 ? (
                                <p className="text-[11px]" style={{ color: "var(--text3)" }}>
                                  None - no domain groups added to Administrators.
                                </p>
                              ) : (
                                <div className="flex flex-wrap gap-1.5">
                                  {(seq.adminGroups ?? []).map((g) => (
                                    <span
                                      key={g}
                                      className="mono inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px]"
                                      style={{ borderColor: "var(--border)", color: "var(--text2)" }}
                                    >
                                      {g}
                                      <button
                                        type="button"
                                        style={{ color: "var(--text3)" }}
                                        onClick={() =>
                                          setTsEdit((prev) =>
                                            (prev ?? []).map((s) =>
                                              s.id === seq.id
                                                ? { ...s, adminGroups: (s.adminGroups ?? []).filter((x) => x !== g) }
                                                : s,
                                            ),
                                          )
                                        }
                                      >
                                        x
                                      </button>
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                          ) : null}
                          {selected ? (
                            <div
                              className="flex flex-wrap items-center gap-2 border-t px-3 py-2"
                              style={{ borderColor: "var(--border)" }}
                            >
                              <span className="text-[10px]" style={{ color: tsDirty ? "var(--amber)" : "var(--text3)" }}>
                                {tsDirty ? "Unsaved changes" : published ? "Published" : "Saved"}
                              </span>
                              <button
                                type="button"
                                className="btn btn-primary ml-auto px-2 py-0.5 text-[11px]"
                                disabled={!tsDirty || tsSaving || Boolean(tsValidationError)}
                                title={tsValidationError ?? "Write the sequence and publish it to the deploy share"}
                                onClick={() => void saveTaskSequences()}
                              >
                                {tsSaving ? "Saving..." : "Save & publish"}
                              </button>
                            </div>
                          ) : null}
                          {selected && !tsIsLinux(seq) ? (
                            (() => {
                              const account = seq.localAccount ?? {
                                enabled: false,
                                name: "localadmin",
                                displayName: "Local Admin",
                                group: "Administrators",
                                mode: "none",
                                passwordSource: "manual",
                                vaultSecret: "",
                                autoLogonCount: 0,
                              };
                              const mode =
                                account.mode ??
                                (account.enabled ? (account.passwordSource === "vault" ? "vault" : "manual") : "none");
                              const patchAccount = (patch: Partial<typeof account>) =>
                                setTsEdit((prev) =>
                                  (prev ?? []).map((s) =>
                                    s.id === seq.id ? { ...s, localAccount: { ...account, ...patch } } : s,
                                  ),
                                );
                              const hasStoredPassword = Boolean(seq.localAccount?.password);
                              return (
                                <div className="border-t px-3 py-2" style={{ borderColor: "var(--border)" }}>
                                  <div className="flex items-center gap-2">
                                    <span className="mono text-[10px] uppercase tracking-wider" style={{ color: "var(--text3)" }}>
                                      Local account
                                    </span>
                                    <select
                                      className="input-box h-[24px] text-[11px]"
                                      value={mode}
                                      onChange={(e) => patchAccount({ mode: e.target.value })}
                                    >
                                      <option value="none">No local account</option>
                                      <option value="manual">Manual account</option>
                                      <option value="vault">Account from the vault</option>
                                    </select>
                                    <span className="text-[10px]" style={{ color: "var(--text3)" }}>
                                      created at first boot
                                    </span>
                                  </div>
                                  {mode === "manual" ? (
                                    <div className="mt-1.5 flex flex-col gap-1.5">
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        <input
                                          className="input-box h-[24px] w-[9rem] text-[11px]"
                                          placeholder="User name"
                                          value={account.name ?? ""}
                                          onChange={(e) => patchAccount({ name: e.target.value })}
                                        />
                                        <input
                                          type="password"
                                          className="input-box h-[24px] min-w-[12rem] text-[11px]"
                                          placeholder={hasStoredPassword ? "Stored - type to replace" : "Password"}
                                          style={tsFieldOutline(seq.id, "account:password")}
                                          value={account.passwordPlain ?? ""}
                                          onChange={(e) => patchAccount({ passwordPlain: e.target.value })}
                                        />
                                        <select
                                          className="input-box h-[24px] text-[11px]"
                                          value={account.group ?? "Administrators"}
                                          onChange={(e) => patchAccount({ group: e.target.value })}
                                        >
                                          <option value="Administrators">Administrators</option>
                                          <option value="Users">Users</option>
                                        </select>
                                      </div>
                                      <label className="flex items-center gap-1.5 text-[11px]">
                                        Auto sign-in after reboot number
                                        <select
                                          className="input-box h-[24px] text-[11px]"
                                          value={account.autoLogonCount ?? 0}
                                          onChange={(e) =>
                                            patchAccount({ autoLogonCount: Number(e.target.value) })
                                          }
                                        >
                                          <option value={0}>0 (not enabled)</option>
                                          <option value={1}>1</option>
                                          <option value={2}>2</option>
                                          <option value={3}>3</option>
                                          <option value={4}>4</option>
                                          <option value={5}>5</option>
                                        </select>
                                      </label>
                                      <p className="text-[10px]" style={{ color: "var(--text3)" }}>
                                        Stored obfuscated, and written to the unattend with Windows&apos; own base64 scheme - not encryption. Fine where LAPS rotates the account.
                                      </p>
                                    </div>
                                  ) : mode === "vault" ? (
                                    <div className="mt-1.5 flex flex-col gap-1.5">
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        <select
                                          className="input-box h-[24px] min-w-[16rem] text-[11px]"
                                          style={tsFieldOutline(seq.id, "account:vaultSecret")}
                                          value={account.vaultSecret ?? ""}
                                          onChange={(e) => patchAccount({ vaultSecret: e.target.value })}
                                        >
                                          <option value="">Choose a vault credential...</option>
                                          {vaultSecrets.map((s) => (
                                            <option key={s.name} value={s.name}>
                                              {s.label || s.name}
                                              {s.userName ? ` - ${s.userName}` : ""}
                                            </option>
                                          ))}
                                          {account.vaultSecret &&
                                          !vaultSecrets.some((s) => s.name === account.vaultSecret) ? (
                                            <option value={account.vaultSecret}>
                                              {account.vaultSecret} (not in the vault)
                                            </option>
                                          ) : null}
                                        </select>
                                        <button
                                          type="button"
                                          className="btn px-1.5 py-0 text-[10px]"
                                          title="Add a local-admin credential (user + password) to the vault, or pick one"
                                          onClick={() => setVaultEditor({ open: true, seqId: seq.id, target: "account" })}
                                        >
                                          Vault...
                                        </button>
                                        <select
                                          className="input-box h-[24px] text-[11px]"
                                          value={account.group ?? "Administrators"}
                                          onChange={(e) => patchAccount({ group: e.target.value })}
                                        >
                                          <option value="Administrators">Administrators</option>
                                          <option value="Users">Users</option>
                                        </select>
                                      </div>
                                      <label className="flex items-center gap-1.5 text-[11px]">
                                        Auto sign-in after reboot number
                                        <select
                                          className="input-box h-[24px] text-[11px]"
                                          value={account.autoLogonCount ?? 0}
                                          onChange={(e) =>
                                            patchAccount({ autoLogonCount: Number(e.target.value) })
                                          }
                                        >
                                          <option value={0}>0 (not enabled)</option>
                                          <option value={1}>1</option>
                                          <option value={2}>2</option>
                                          <option value={3}>3</option>
                                          <option value={4}>4</option>
                                          <option value={5}>5</option>
                                        </select>
                                      </label>
                                      <p className="text-[10px]" style={{ color: "var(--text3)" }}>
                                        The user name and password both come from the selected vault credential, read only when the sequence is published - never stored in the sequence.
                                      </p>
                                    </div>
                                  ) : null}
                                </div>
                              );
                            })()
                          ) : null}
                          {selected ? (
                            <div className="border-t px-3 py-2" style={{ borderColor: "var(--border)" }}>
                              <div className="mb-1.5 flex items-center gap-2">
                                <span
                                  className="mono text-[10px] uppercase tracking-wider"
                                  style={{ color: "var(--text3)" }}
                                  title={
                                    tsIsLinux(seq)
                                      ? "Run as root inside the installed system at the end of the install, before it reboots (no services are running yet). Anything that needs the running system goes in the first-boot script."
                                      : undefined
                                  }
                                >
                                  {tsIsLinux(seq) ? "End-of-install steps" : "First-boot steps"}
                                </span>
                                <span className="ml-auto flex gap-1">
                                  {(
                                    [
                                      ["reg", "+ Reg key"],
                                      ["cmd", tsIsLinux(seq) ? "+ Bash" : "+ Command"],
                                      ["pwsh", "+ PowerShell"],
                                      ["script", "+ Script by URL"],
                                    ] as const
                                  )
                                    // A Linux step is one bash -c line run in-target at the end of the
                                    // install; registry keys and PowerShell are Windows verbs and the
                                    // builder skips them anyway.
                                    .filter(([t]) => !tsIsLinux(seq) || t === "cmd")
                                    .map(([t, label]) => (
                                    <button
                                      key={t}
                                      type="button"
                                      className="btn px-1.5 py-0 text-[10px]"
                                      disabled={(seq.steps?.length ?? 0) >= 32}
                                      onClick={() =>
                                        setTsEdit((prev) =>
                                          (prev ?? []).map((s) =>
                                            s.id === seq.id
                                              ? {
                                                  ...s,
                                                  steps: [
                                                    ...(s.steps ?? []),
                                                    t === "reg"
                                                      ? { _key: `s${tsStepKeyCounter++}`, type: "reg", description: "", op: "add", path: "", name: "", valueType: "REG_SZ", data: "" }
                                                      : t === "script"
                                                        ? { _key: `s${tsStepKeyCounter++}`, type: "script", description: "", file: "", url: "" }
                                                        : { _key: `s${tsStepKeyCounter++}`, type: t, description: "", command: "" },
                                                  ],
                                                }
                                              : s,
                                          ),
                                        )
                                      }
                                    >
                                      {label}
                                    </button>
                                  ))}
                                </span>
                              </div>
                              {stepLibrary && !tsIsLinux(seq) ? (
                                (() => {
                                  const pick = libraryPick[seq.id] ?? { entryId: "", value: "" };
                                  const entries = libraryFor(seq.kind);
                                  const entry = entries.find((e) => e.id === pick.entryId);
                                  const categories = Array.from(new Set(entries.map((e) => e.category)));
                                  return (
                                    <div className="mb-1.5 flex flex-col gap-1">
                                      <div className="flex flex-wrap items-center gap-1.5">
                                        <span className="text-[10px]" style={{ color: "var(--text3)" }}>
                                          Add a common setting
                                        </span>
                                        <select
                                          className="input-box h-[24px] max-w-[16rem] text-[11px]"
                                          value={pick.entryId}
                                          onChange={(e) =>
                                            setLibraryPick((prev) => ({
                                              ...prev,
                                              [seq.id]: { entryId: e.target.value, value: "" },
                                            }))
                                          }
                                        >
                                          <option value="">Choose...</option>
                                          {categories.map((cat) => (
                                            <optgroup key={cat} label={cat}>
                                              {entries
                                                .filter((e) => e.category === cat)
                                                .map((e) => (
                                                  <option key={e.id} value={e.id}>
                                                    {e.name}
                                                    {e.risk === "caution" ? " (caution)" : ""}
                                                  </option>
                                                ))}
                                            </optgroup>
                                          ))}
                                        </select>
                                        {entry?.parameter ? (
                                          entry.parameter.type === "choice" ? (
                                            <select
                                              className="input-box h-[24px] text-[11px]"
                                              value={pick.value || entry.parameter.default}
                                              onChange={(e) =>
                                                setLibraryPick((prev) => ({
                                                  ...prev,
                                                  [seq.id]: { entryId: pick.entryId, value: e.target.value },
                                                }))
                                              }
                                            >
                                              {(entry.parameter.choices ?? []).map((c) => (
                                                <option key={c} value={c}>
                                                  {c}
                                                </option>
                                              ))}
                                            </select>
                                          ) : (
                                            <input
                                              className="input-box h-[24px] min-w-[14rem] text-[11px]"
                                              placeholder={entry.parameter.label}
                                              value={pick.value || entry.parameter.default}
                                              onChange={(e) =>
                                                setLibraryPick((prev) => ({
                                                  ...prev,
                                                  [seq.id]: { entryId: pick.entryId, value: e.target.value },
                                                }))
                                              }
                                            />
                                          )
                                        ) : null}
                                        <button
                                          type="button"
                                          className="btn px-1.5 py-0 text-[10px]"
                                          disabled={!pick.entryId || libraryBusy || (seq.steps?.length ?? 0) >= 32}
                                          onClick={() => void addStepFromLibrary(seq.id, seq.kind)}
                                        >
                                          + Add
                                        </button>
                                        {entry ? (
                                          <a
                                            href={entry.source}
                                            target="_blank"
                                            rel="noreferrer"
                                            className="text-[10px]"
                                            style={{ color: "var(--text2)" }}
                                          >
                                            docs &gt;
                                          </a>
                                        ) : null}
                                      </div>
                                      {entry ? (
                                        <p className="text-[10px]" style={{ color: "var(--text3)" }}>
                                          {entry.description}
                                        </p>
                                      ) : null}
                                    </div>
                                  );
                                })()
                              ) : null}
                              {(seq.steps ?? []).length === 0 ? (
                                <p className="text-[11px]" style={{ color: "var(--text3)" }}>
                                  {tsIsLinux(seq)
                                    ? "None - nothing runs at the end of the install beyond fetching the first-boot script, if one is set."
                                    : "None - nothing runs at first boot beyond Windows setup itself."}
                                </p>
                              ) : (
                                (seq.steps ?? []).map((step, idx) => {
                                  const updateStep = (patch: Partial<PxeBootTaskSequenceStep>) =>
                                    setTsEdit((prev) =>
                                      (prev ?? []).map((s) =>
                                        s.id === seq.id
                                          ? {
                                              ...s,
                                              steps: (s.steps ?? []).map((st, i) => (i === idx ? { ...st, ...patch } : st)),
                                            }
                                          : s,
                                      ),
                                    );
                                  const moveStep = (dir: -1 | 1) =>
                                    setTsEdit((prev) =>
                                      (prev ?? []).map((s) => {
                                        if (s.id !== seq.id) return s;
                                        const steps = [...(s.steps ?? [])];
                                        const j = idx + dir;
                                        if (j < 0 || j >= steps.length) return s;
                                        [steps[idx], steps[j]] = [steps[j], steps[idx]];
                                        return { ...s, steps };
                                      }),
                                    );
                                  return (
                                    <div
                                      key={step._key ?? String(idx)}
                                      className="mb-1.5 rounded border px-2 py-1.5"
                                      style={{ borderColor: "var(--border)" }}
                                    >
                                      <div className="mb-1 flex items-center gap-1.5">
                                        <span className="mono text-[10px]" style={{ color: "var(--text3)" }}>
                                          {idx + 1}
                                        </span>
                                        <span
                                          className="mono rounded border px-1 text-[9px] uppercase"
                                          style={{ borderColor: "var(--border)", color: "var(--text3)" }}
                                        >
                                          {step.type === "pwsh"
                                            ? "PowerShell"
                                            : step.type === "pwshEncoded"
                                              ? "PS script"
                                              : step.type === "script"
                                                ? "Script"
                                                : step.type === "reg"
                                                  ? "Reg"
                                                  : tsIsLinux(seq)
                                                    ? "Bash"
                                                    : "Cmd"}
                                        </span>
                                        <input
                                          className="input-box mono h-[22px] flex-1 text-[10px]"
                                          placeholder="Description..."
                                          value={step.description}
                                          spellCheck={false}
                                          onChange={(e) => updateStep({ description: e.target.value })}
                                        />
                                        <button type="button" className="mono text-[10px]" style={{ color: "var(--text3)" }} disabled={idx === 0} title="Move up" onClick={() => moveStep(-1)}>
                                          ^
                                        </button>
                                        <button type="button" className="mono text-[10px]" style={{ color: "var(--text3)" }} disabled={idx === (seq.steps?.length ?? 0) - 1} title="Move down" onClick={() => moveStep(1)}>
                                          v
                                        </button>
                                        <button
                                          type="button"
                                          className="mono text-[10px]"
                                          style={{ color: "var(--red, #c33)" }}
                                          title="Remove step"
                                          onClick={() =>
                                            setTsEdit((prev) =>
                                              (prev ?? []).map((s) =>
                                                s.id === seq.id
                                                  ? { ...s, steps: (s.steps ?? []).filter((_, i) => i !== idx) }
                                                  : s,
                                              ),
                                            )
                                          }
                                        >
                                          x
                                        </button>
                                      </div>
                                      {step.type === "reg" ? (
                                        <div className="flex flex-wrap items-center gap-1.5">
                                          <select
                                            className="input-box mono h-[22px] text-[10px]"
                                            value={step.op ?? "add"}
                                            onChange={(e) => updateStep({ op: e.target.value })}
                                          >
                                            <option value="add">add</option>
                                            <option value="delete">delete</option>
                                          </select>
                                          <input
                                            className="input-box mono h-[22px] min-w-[200px] flex-1 text-[10px]"
                                            placeholder="HKLM\Path\To\Key"
                                            value={step.path ?? ""}
                                            spellCheck={false}
                                            onChange={(e) => updateStep({ path: e.target.value })}
                                          />
                                          <input
                                            className="input-box mono h-[22px] w-[140px] text-[10px]"
                                            placeholder="Value name"
                                            value={step.name ?? ""}
                                            spellCheck={false}
                                            onChange={(e) => updateStep({ name: e.target.value })}
                                          />
                                          {(step.op ?? "add") === "add" ? (
                                            <>
                                              <select
                                                className="input-box mono h-[22px] text-[10px]"
                                                value={step.valueType ?? "REG_SZ"}
                                                onChange={(e) => updateStep({ valueType: e.target.value })}
                                              >
                                                {["REG_SZ", "REG_DWORD", "REG_QWORD", "REG_EXPAND_SZ", "REG_MULTI_SZ"].map((t) => (
                                                  <option key={t} value={t}>
                                                    {t}
                                                  </option>
                                                ))}
                                              </select>
                                              <input
                                                className="input-box mono h-[22px] w-[160px] text-[10px]"
                                                placeholder="Data"
                                                value={step.data ?? ""}
                                                spellCheck={false}
                                                onChange={(e) => updateStep({ data: e.target.value })}
                                              />
                                            </>
                                          ) : null}
                                        </div>
                                      ) : step.type === "script" ? (
                                        (() => {
                                          const ps1 = (tsPayload?.firstBootScripts ?? []).filter((f) => /\.ps1$/i.test(f));
                                          const choice = step.file ? step.file : step.url ? "url" : "";
                                          return (
                                            <div className="flex flex-col gap-1">
                                              <div className="flex items-center gap-1.5">
                                                <select
                                                  className="input-box mono h-[22px] flex-1 text-[10px]"
                                                  value={choice}
                                                  title="A .ps1 from the Scripts folder, served by Netboot's HTTP at /Scripts/, or any URL. Streamed at first boot - nothing is embedded, so the script can be any length."
                                                  onChange={(e) =>
                                                    updateStep(
                                                      e.target.value === "url"
                                                        ? { file: "", url: step.url || "http://" }
                                                        : { file: e.target.value, url: "" },
                                                    )
                                                  }
                                                >
                                                  <option value="">Choose a script...</option>
                                                  {ps1.map((f) => (
                                                    <option key={f} value={f}>
                                                      {f} - from the library
                                                    </option>
                                                  ))}
                                                  <option value="url">Custom URL...</option>
                                                  {step.file && !ps1.includes(step.file) ? (
                                                    <option value={step.file}>{step.file} (missing from the library)</option>
                                                  ) : null}
                                                </select>
                                                <button
                                                  type="button"
                                                  className="btn px-1.5 py-0 text-[10px]"
                                                  title="Copy a .ps1 from this machine into the Scripts folder and select it here"
                                                  onClick={() =>
                                                    void importFirstBootScript("windows").then((name) => {
                                                      if (name) updateStep({ file: name, url: "" });
                                                    })
                                                  }
                                                >
                                                  Add...
                                                </button>
                                                <button
                                                  type="button"
                                                  className="btn px-1.5 py-0 text-[10px]"
                                                  title={`Open ${tsPayload?.scriptsDir ?? "the Scripts folder"} in the file manager`}
                                                  onClick={() => void openScriptsFolder()}
                                                >
                                                  Folder
                                                </button>
                                              </div>
                                              {choice === "url" ? (
                                                <input
                                                  className="input-box mono h-[22px] w-full text-[10px]"
                                                  placeholder="http://... - fetched at first boot"
                                                  value={step.url ?? ""}
                                                  spellCheck={false}
                                                  onChange={(e) => updateStep({ url: e.target.value.trim(), file: "" })}
                                                />
                                              ) : null}
                                              <span className="text-[10px]" style={{ color: "var(--text3)" }}>
                                                Runs as SYSTEM from SetupComplete: powershell -Command &quot;irm &apos;&lt;url&gt;&apos; | iex&quot;. No $PSScriptRoot - the script is streamed, not saved.
                                              </span>
                                            </div>
                                          );
                                        })()
                                      ) : (
                                        (() => {
                                          // -EncodedCommand is base64 of UTF-16LE: 8/3 of the script's length,
                                          // plus the powershell.exe prefix and the log redirect, on ONE cmd line.
                                          const encodedLength =
                                            step.type === "pwshEncoded" ? Math.ceil(((step.command ?? "").length * 2) / 3) * 4 + 90 : 0;
                                          const tooLong = encodedLength > 8191;
                                          return (
                                            <div className="flex flex-col gap-1">
                                              <input
                                                className="input-box mono h-[22px] w-full text-[10px]"
                                                style={tooLong ? { borderColor: "var(--amber)" } : undefined}
                                                placeholder={
                                                  step.type === "pwsh"
                                                    ? "PowerShell command..."
                                                    : tsIsLinux(seq)
                                                      ? "bash -c ... as root in the installed system, end of install"
                                                      : "Command..."
                                                }
                                                value={step.command ?? ""}
                                                spellCheck={false}
                                                onChange={(e) => updateStep({ command: e.target.value })}
                                              />
                                              {tooLong ? (
                                                <span className="text-[10px]" style={{ color: "var(--amber)" }}>
                                                  About {encodedLength} characters once encoded - over cmd&apos;s 8191-character line limit, so this step will not run at first boot. Save the script as a .ps1 in the Scripts folder and use a Script by URL step instead.
                                                </span>
                                              ) : null}
                                            </div>
                                          );
                                        })()
                                      )}
                                    </div>
                                  );
                                })
                              )}
                            </div>
                          ) : null}
                        </div>
                      );
                    })}
                    <div className="mt-2 flex items-center gap-2">
                      <input
                        className="input-box mono h-[26px] flex-1 text-[11px]"
                        placeholder="New sequence name..."
                        value={tsNewName}
                        spellCheck={false}
                        onChange={(e) => setTsNewName(e.target.value)}
                      />
                      <div className="input-box h-[26px]">
                        <select
                          className="text-[11px]"
                          value={tsNewPlatform}
                          title="Windows compiles to unattend.xml; Debian compiles to a d-i preseed. The fields on offer differ, so this is chosen once."
                          onChange={(e) => setTsNewPlatform(e.target.value)}
                        >
                          <option value="windows">Windows</option>
                          <option value="debian">Debian</option>
                          <option value="ubuntu">Ubuntu</option>
                        </select>
                      </div>
                      <button
                        type="button"
                        className="btn py-0.5 text-[10px]"
                        disabled={(tsEdit?.length ?? 0) >= 8}
                        onClick={() => {
                          const id = `custom-${Date.now().toString(36)}`;
                          setTsEdit((prev) => [
                            ...(prev ?? []),
                            {
                              id,
                              name: tsNewName.trim() || "New sequence",
                              platform: tsNewPlatform,
                              // kind is a Windows role; a Linux sequence has none.
                              kind: tsNewPlatform === "windows" ? "client" : "",
                              enabled: false,
                              fields: { ...tsDefaultFields(tsNewPlatform) },
                              adminGroups: [],
                              steps: [],
                            },
                          ]);
                          setTsNewName("");
                          setTsSelectedId(id);
                        }}
                      >
                        New sequence
                      </button>
                    </div>
                  </div>
                ) : null}
              </section>
              )}
            </>
          )}
        </div>
      </PanelShell>

      <ConfirmModal
        open={!!replaceConfirm}
        title="Replace boot WIM?"
        subtitle={replaceConfirm?.fileName}
        confirmLabel="Yes"
        cancelLabel="No"
        body={
          <p className="text-[12px] leading-relaxed" style={{ color: "var(--text2)" }}>
            Would you like to replace the existing WIM{" "}
            <strong>{replaceConfirm?.fileName}</strong> with the file you selected?
          </p>
        }
        onCancel={() => setReplaceConfirm(null)}
        onConfirm={() => confirmReplaceWim()}
      />

      <ConfirmModal
        open={!!restartConfirm}
        title="Restart services while devices are imaging?"
        subtitle={restartConfirm ? `${restartConfirm.imagingClientsActive} device(s) imaging right now` : undefined}
        danger
        confirmLabel="Restart anyway"
        body={
          <div className="flex flex-col gap-2">
            <ul className="mono text-[11px]" style={{ color: "var(--text)" }}>
              {(restartConfirm?.clients ?? []).map((c) => (
                <li key={c.serial}>
                  {c.serial}
                  {c.model ? ` - ${c.model}` : ""}
                  {c.ip ? ` (${c.ip})` : ""}
                </li>
              ))}
            </ul>
            <p className="text-[12px] leading-relaxed" style={{ color: "var(--text2)" }}>
              Restarting stops the boot menu, boot image downloads and log pushes while the services come
              back. A device that is still booting will fail and need another PXE boot. The Deploy$ share
              and ISO mounts stay up, so an apply already copying from Z: carries on; the log lines it
              pushes during the restart are lost.
            </p>
          </div>
        }
        onCancel={() => setRestartConfirm(null)}
        onConfirm={() => confirmRestartServices()}
      />

      <ConfirmModal
        open={!!removeTarget}
        title="Remove boot WIM"
        subtitle={removeTarget?.fileName}
        danger
        confirmLabel="Remove"
        body={
          <p className="text-[12px] leading-relaxed" style={{ color: "var(--text2)" }}>
            Delete this boot image from the local PXE store? Targets using it will fail until another WIM is set as
            default.
          </p>
        }
        onCancel={() => setRemoveTarget(null)}
        onConfirm={() => confirmRemoveWim()}
      />

      <ConfirmModal
        open={!!isoWimPick}
        title="Choose a WIM to import"
        subtitle={isoWimPick?.isoFileName}
        confirmLabel="Import"
        cancelLabel="Cancel"
        body={
          <div className="flex flex-col gap-2">
            <p className="text-[12px] leading-relaxed" style={{ color: "var(--text2)" }}>
              This ISO contains more than one boot image. Pick which .wim to extract into the boot WIM store.
            </p>
            <select
              className="input-box mono text-[11px]"
              value={isoWimPick?.selected ?? ""}
              onChange={(e) => setIsoWimPick((prev) => (prev ? { ...prev, selected: e.target.value } : prev))}
            >
              {isoWimPick?.entries.map((entry) => (
                <option key={entry.path} value={entry.path}>
                  {entry.displayPath} ({formatFileSize(entry.sizeBytes)})
                </option>
              ))}
            </select>
          </div>
        }
        onCancel={() => setIsoWimPick(null)}
        onConfirm={() => confirmIsoWimPick()}
      />

      <ConfirmModal
        open={!!isoWimReplace}
        title="Replace boot WIM?"
        subtitle={isoWimReplace?.targetFileName}
        confirmLabel="Yes"
        cancelLabel="No"
        body={
          <p className="text-[12px] leading-relaxed" style={{ color: "var(--text2)" }}>
            A boot WIM named <strong>{isoWimReplace?.targetFileName}</strong> already exists. Replace it with the
            image extracted from this ISO?
          </p>
        }
        onCancel={() => setIsoWimReplace(null)}
        onConfirm={() => confirmIsoWimReplace()}
      />

      {menuRebuildMessage ? <PxeMenuRebuildOverlay message={menuRebuildMessage} /> : null}

      <VaultEditorOverlay
        open={vaultEditor.open}
        onClose={() => setVaultEditor({ open: false })}
        onChange={() => void loadVaultSecrets()}
        onPick={(secretName) => {
          const seqId = vaultEditor.seqId;
          if (!seqId) return;
          const target = vaultEditor.target ?? "join";
          setTsEdit((prev) =>
            (prev ?? []).map((s) => {
              if (s.id !== seqId) return s;
              if (target === "account") {
                const acct = s.localAccount ?? { enabled: true, name: "localadmin", mode: "vault" };
                return { ...s, localAccount: { ...acct, mode: "vault", vaultSecret: secretName } };
              }
              if (target === "debianUser") {
                return { ...s, fields: { ...s.fields, userSource: "vault", userVaultSecret: secretName } };
              }
              return { ...s, fields: { ...s.fields, joinCredential: `vault:${secretName}` } };
            }),
          );
        }}
      />
      <InfrastructureCredentialsOverlay
        open={credentialsOpen}
        onClose={() => setCredentialsOpen(false)}
        onVaultChange={() => reloadConfig()}
      />
    </>
  );
}

function PxeMenuRebuildOverlay({ message }: { message: string }) {
  return createPortal(
    <div
      className="fixed inset-0 z-[220] flex items-center justify-center"
      style={{ background: "rgba(15, 17, 23, 0.72)" }}
      aria-live="polite"
      aria-busy="true"
    >
      <div
        className="mx-4 w-[min(440px,92vw)] rounded-md p-6 text-center"
        style={{
          background: "var(--surface)",
          border: "1px solid var(--border)",
          boxShadow: "0 12px 40px rgba(0, 0, 0, 0.35)",
        }}
      >
        <div className="cond mb-2 text-[16px] font-semibold" style={{ color: "var(--text)" }}>
          {message}
        </div>
        <div className="text-[12px] leading-relaxed" style={{ color: "var(--text2)" }}>
          Updating boot.ipxe and PXE menu files on disk. Do not change defaults again until this finishes.
        </div>
        <div
          className="mono mt-4 text-[10px] uppercase tracking-wider"
          style={{ color: "var(--text3)", letterSpacing: "0.12em" }}
        >
          Please wait
        </div>
      </div>
    </div>,
    document.body,
  );
}
