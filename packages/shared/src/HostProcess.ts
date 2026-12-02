import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as NodeOS from "node:os";
import * as NodeSea from "node:sea";

export const Platform = Context.Reference<NodeJS.Platform>(
  "@hobotnica/shared/HostProcess/Platform",
  {
    defaultValue: () => process.platform,
  },
);

export const Architecture = Context.Reference<NodeJS.Architecture>(
  "@hobotnica/shared/HostProcess/Architecture",
  {
    defaultValue: () => process.arch,
  },
);

export const LinuxLibc = Context.Reference<"gnu" | "musl">(
  "@hobotnica/shared/HostProcess/LinuxLibc",
  {
    defaultValue: () => {
      try {
        const report = process.report?.getReport() as
          | { header?: { glibcVersionRuntime?: unknown } }
          | undefined;
        return typeof report?.header?.glibcVersionRuntime === "string" ? "gnu" : "musl";
      } catch {
        return "musl";
      }
    },
  },
);

export const Hostname = Context.Reference<string>("@hobotnica/shared/HostProcess/Hostname", {
  defaultValue: () => NodeOS.hostname(),
});

export const HomeDirectory = Context.Reference<string>(
  "@hobotnica/shared/HostProcess/HomeDirectory",
  {
    defaultValue: () => NodeOS.homedir(),
  },
);

export const Environment = Context.Reference<NodeJS.ProcessEnv>(
  "@hobotnica/shared/HostProcess/Environment",
  {
    defaultValue: () => process.env,
  },
);

export const TemporaryDirectory = Context.Reference<string>(
  "@hobotnica/shared/HostProcess/TemporaryDirectory",
  { defaultValue: () => NodeOS.tmpdir() },
);

export const WorkingDirectory = Context.Reference<string>(
  "@hobotnica/shared/HostProcess/WorkingDirectory",
  {
    defaultValue: () => process.cwd(),
  },
);

export const ExecutablePath = Context.Reference<string>(
  "@hobotnica/shared/HostProcess/ExecutablePath",
  {
    defaultValue: () => process.execPath,
  },
);

export const Arguments = Context.Reference<ReadonlyArray<string>>(
  "@hobotnica/shared/HostProcess/Arguments",
  {
    defaultValue: () => process.argv,
  },
);

export const IsExecutable = Context.Reference<boolean>(
  "@hobotnica/shared/HostProcess/IsExecutable",
  {
    defaultValue: () => NodeSea.isSea(),
  },
);

export class HostnameLookupError extends Schema.TaggedError<HostnameLookupError>()(
  "HostnameLookupError",
  { hostname: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not resolve ${this.hostname}.`;
  }
}

export const UserId = Context.Reference<number | undefined>(
  "@hobotnica/shared/HostProcess/UserId",
  {
    defaultValue: () => process.getuid?.(),
  },
);

export const isWindows = Effect.map(Platform, (platform) => platform === "win32");
