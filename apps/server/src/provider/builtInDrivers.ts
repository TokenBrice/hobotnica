import {
  AcpRegistryDriver,
  type AcpRegistryDriverEnv,
} from "@hobotnica/provider-acp-registry/server";
import { DeepSeekDriver, type DeepSeekDriverEnv } from "@hobotnica/provider-deepseek/server";
import { GrokDriver, type GrokDriverEnv } from "@hobotnica/provider-grok/server";
import { AntigravityDriver, type AntigravityDriverEnv } from "./Drivers/AntigravityDriver.ts";
import { ClaudeDriver, type ClaudeDriverEnv } from "./Drivers/ClaudeDriver.ts";
import { CodexDriver, type CodexDriverEnv } from "./Drivers/CodexDriver.ts";
import type { AnyProviderDriver } from "@hobotnica/provider-core/server/driver";

export type BuiltInDriversEnv =
  | AcpRegistryDriverEnv
  | AntigravityDriverEnv
  | ClaudeDriverEnv
  | CodexDriverEnv
  | DeepSeekDriverEnv
  | GrokDriverEnv;

export const BUILT_IN_DRIVERS: ReadonlyArray<AnyProviderDriver<BuiltInDriversEnv>> = [
  CodexDriver,
  ClaudeDriver,
  AntigravityDriver,
  GrokDriver,
  DeepSeekDriver,
  AcpRegistryDriver,
];
