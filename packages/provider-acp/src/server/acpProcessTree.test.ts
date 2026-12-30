import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it, vi } from "@effect/vitest";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import * as AcpProcessTree from "./acpProcessTree.ts";

const identity = (
  pid: number,
  ppid: number,
  pgid: number,
  sid: number,
  startTime = String(pid),
  state = "S",
): AcpProcessTree.AcpPosixProcessIdentity => ({
  executable: `/proc/${pid}/exe`,
  pgid,
  pid,
  ppid,
  sid,
  startTime,
  state,
});

function makeController(input: {
  readonly processes: ReadonlyArray<AcpProcessTree.AcpPosixProcessIdentity>;
  readonly onProcess?: (
    processes: Map<number, AcpProcessTree.AcpPosixProcessIdentity>,
    pid: number,
    signal: NodeJS.Signals,
  ) => void;
}) {
  const processes = new Map(input.processes.map((process) => [process.pid, process]));
  const signals: Array<string> = [];
  const controller: AcpProcessTree.AcpPosixProcessTreeController = {
    childPidsOf: (pid) =>
      [...processes.values()]
        .filter((process) => process.ppid === pid)
        .map((process) => process.pid),
    childrenOf: (pid) => [...processes.values()].filter((process) => process.ppid === pid),
    identity: (pid) => processes.get(pid),
    snapshot: () => [...processes.values()],
    signalProcess: (pid, signal) => {
      signals.push(`process:${pid}:${signal}`);
      if (input.onProcess) return input.onProcess(processes, pid, signal);
      processes.delete(pid);
    },
  };
  return { controller, processes, signals };
}

const server = () => identity(process.pid, 1, process.pid, process.pid, "server");

describe("terminatePosixOwnedProcessTree", () => {
  it("parses unified cgroup paths and escaped cgroup2 mountinfo", () => {
    expect(AcpProcessTree.parseUnifiedCgroupPath("0::/user.slice/app.scope\n")).toBe(
      "/user.slice/app.scope",
    );
    expect(AcpProcessTree.parseUnifiedCgroupPath("0::/one\n0::/two\n")).toBeUndefined();
    expect(AcpProcessTree.isSafeCgroupPath("/user.slice/app.scope")).toBe(true);
    expect(AcpProcessTree.isSafeCgroupPath("/user.slice/../escape")).toBe(false);
    expect(AcpProcessTree.isSafeCgroupPath("/user.slice/app.scope (deleted)")).toBe(false);
    expect(
      AcpProcessTree.parseCgroup2Mounts(
        "42 31 0:37 /user.slice /sys/fs/cgroup/user\\040mount rw - cgroup2 cgroup2 rw\n",
      )[0],
    ).toEqual({ mountPoint: "/sys/fs/cgroup/user mount", root: "/user.slice" });
    expect(
      AcpProcessTree.parseCgroup2Mounts("42 31 0:37 / /sys/fs/cgroup rw - tmpfs tmpfs rw\n")[0],
    ).toBeUndefined();
    expect(
      AcpProcessTree.parseCgroup2Mounts(
        "41 31 0:36 /other /sys/fs/cgroup/other rw - cgroup2 cgroup2 rw\n" +
          "42 31 0:37 /user.slice /sys/fs/cgroup/user rw - cgroup2 cgroup2 rw\n",
      ),
    ).toHaveLength(2);
  });

  it.live("sweeps empty t3-acp sibling leases owned by dead pids only", () =>
    Effect.sync(() => {
      const parent = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "acp-cgroup-stale-siblings-"),
      );
      // Unlike cgroupfs, temp directories cannot rmdir with control files; inject populated/remove.
      const populatedByPath = new Map<string, "0" | "1">();
      const writeSibling = (name: string, populated: "0" | "1" | null) => {
        const path = NodePath.join(parent, name);
        NodeFS.mkdirSync(path);
        if (populated !== null) populatedByPath.set(path, populated);
        return path;
      };
      const deadPid = 2_147_483_646;
      const liveForeignPid = 2_147_483_645;
      const staleEmpty = writeSibling(`hobotnica-acp-${deadPid}-aaaa`, "0");
      const currentPidSibling = writeSibling(`hobotnica-acp-${process.pid}-bbbb`, "0");
      const liveForeignSibling = writeSibling(`hobotnica-acp-${liveForeignPid}-cccc`, "0");
      const stalePopulated = writeSibling(`hobotnica-acp-${deadPid}-dddd`, "1");
      const unrelated = writeSibling("other-lease", "0");
      const isProcessAlive = (pid: number) => pid === process.pid || pid === liveForeignPid;
      try {
        AcpProcessTree.sweepStaleLinuxCgroupSiblings(parent, {
          isProcessAlive,
          readPopulated: (path) => populatedByPath.get(path),
          remove: (path) => {
            populatedByPath.delete(path);
            NodeFS.rmdirSync(path);
          },
        });
        expect(NodeFS.existsSync(staleEmpty)).toBe(false);
        expect(NodeFS.existsSync(currentPidSibling)).toBe(true);
        expect(NodeFS.existsSync(liveForeignSibling)).toBe(true);
        expect(NodeFS.existsSync(stalePopulated)).toBe(true);
        expect(NodeFS.existsSync(unrelated)).toBe(true);
        writeSibling(`hobotnica-acp-${deadPid}-eeee`, null);
        AcpProcessTree.sweepStaleLinuxCgroupSiblings(parent, {
          isProcessAlive,
          readPopulated: (path) => populatedByPath.get(path),
          remove: (path) => {
            populatedByPath.delete(path);
            NodeFS.rmdirSync(path);
          },
        });
        expect(NodeFS.existsSync(NodePath.join(parent, `hobotnica-acp-${deadPid}-eeee`))).toBe(
          true,
        );
        expect(NodeFS.existsSync(currentPidSibling)).toBe(true);
      } finally {
        NodeFS.rmSync(parent, { recursive: true, force: true });
      }
    }),
  );

  it.live("preserves exact argv and the caller's environment through the wrapper", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "linux") return;
      const lease = AcpProcessTree.makeLinuxCgroupController().create();
      if (lease === undefined) return;
      const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "acp-cgroup-wrapper-"));
      const linkedNode = NodePath.join(scratch, "T3 Code AppImage 'quoted'");
      const bareGrok = NodePath.join(scratch, "grok");
      const relativeBin = NodePath.join(scratch, "relative-bin");
      const directoryBin = NodePath.join(scratch, "directory-bin");
      const validBin = NodePath.join(scratch, "valid-bin");
      const outputPath = NodePath.join(scratch, "argv.json");
      NodeFS.mkdirSync(relativeBin);
      NodeFS.mkdirSync(NodePath.join(directoryBin, "grok"), { recursive: true });
      NodeFS.mkdirSync(validBin);
      NodeFS.symlinkSync(process.execPath, linkedNode);
      NodeFS.symlinkSync(process.execPath, bareGrok);
      NodeFS.symlinkSync(process.execPath, NodePath.join(relativeBin, "grok"));
      NodeFS.symlinkSync(process.execPath, NodePath.join(validBin, "grok"));
      expect(
        AcpProcessTree.resolveLinuxCgroupTargetCommand("grok", scratch, { PATH: scratch }),
      ).toBe(bareGrok);
      expect(AcpProcessTree.resolveLinuxCgroupTargetCommand("grok", scratch, { PATH: "" })).toBe(
        bareGrok,
      );
      // Undefined PATH searches /usr/bin:/bin; the bareGrok fixture lives only in cwd.
      expect(
        AcpProcessTree.resolveLinuxCgroupTargetCommand("grok", scratch, { PATH: undefined }),
      ).toBeUndefined();
      expect(
        AcpProcessTree.resolveLinuxCgroupTargetCommand("sh", scratch, { PATH: undefined }),
      ).toBeDefined();
      expect(
        AcpProcessTree.resolveLinuxCgroupTargetCommand("grok", scratch, {
          PATH: "relative-bin",
        }),
      ).toBe(NodePath.join(relativeBin, "grok"));
      expect(
        AcpProcessTree.resolveLinuxCgroupTargetCommand("grok", scratch, {
          PATH: `directory-bin${NodePath.delimiter}valid-bin`,
        }),
      ).toBe(NodePath.join(validBin, "grok"));
      const target = [
        'const fs = require("node:fs");',
        "fs.writeFileSync(process.argv[1], JSON.stringify({",
        "  args: process.argv.slice(2),",
        "  electron: process.env.ELECTRON_RUN_AS_NODE,",
        "}));",
      ].join("\n");
      const wrapped = AcpProcessTree.wrapCommandForLinuxCgroup(lease, linkedNode, [
        "-e",
        target,
        outputPath,
        "space value",
        "single'quote",
        'double"quote',
      ]);
      try {
        const result = NodeChildProcess.spawnSync(wrapped.command, wrapped.args, {
          encoding: "utf8",
          env: {
            ...process.env,
            ELECTRON_RUN_AS_NODE: "1",
          },
        });
        expect(result.status, result.stderr).toBe(0);
        expect(NodeFS.readFileSync(outputPath, "utf8")).toBe(
          '{"args":["space value","single\'quote","double\\"quote"],"electron":"1"}',
        );
      } finally {
        yield* AcpProcessTree.terminateLinuxCgroupLease(lease).pipe(Effect.ignore);
        NodeFS.rmSync(scratch, { recursive: true, force: true });
      }
    }),
  );

  it("contains a packaged-runtime command without requiring cgroup delegation", () => {
    if (HostProcess.Platform.defaultValue() !== "linux") return;
    const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "acp-cgroup-wrapper-fake-"));
    const leasePath = NodePath.join(scratch, "lease with spaces");
    const outputPath = NodePath.join(scratch, "argv output");
    NodeFS.mkdirSync(leasePath);
    NodeFS.writeFileSync(NodePath.join(leasePath, "cgroup.procs"), "");
    const relativePath = AcpProcessTree.parseUnifiedCgroupPath(
      NodeFS.readFileSync("/proc/self/cgroup", "utf8"),
    );
    expect(relativePath).toBeDefined();
    const lease: AcpProcessTree.AcpLinuxCgroupLease = {
      contains: () => false,
      exists: () => true,
      path: leasePath,
      relativePath: relativePath!,
      kill: () => undefined,
      populated: () => false,
      remove: () => undefined,
    };
    const packagedExecPath = vi.spyOn(process, "execPath", "get").mockReturnValue("/bin/sh");
    try {
      const wrapped = AcpProcessTree.wrapCommandForLinuxCgroup(lease, "/bin/sh", [
        "-c",
        'printf "%s\\n" "$0" "$1" "$2" "$3" "${ELECTRON_RUN_AS_NODE-}" > "$4"; printf "fd3-ready" >&3',
        "packaged-target",
        "space value",
        "single'quote",
        'double"quote',
        outputPath,
      ]);
      const result = NodeChildProcess.spawnSync(wrapped.command, wrapped.args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "caller",
        },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.output[3]).toBe("fd3-ready");
      expect(NodeFS.readFileSync(outputPath, "utf8")).toBe(
        "packaged-target\nspace value\nsingle'quote\ndouble\"quote\ncaller\n",
      );
      expect(NodeFS.readFileSync(NodePath.join(leasePath, "cgroup.procs"), "utf8")).toMatch(
        /^\d+\n$/,
      );

      const mismatch = AcpProcessTree.wrapCommandForLinuxCgroup(
        { ...lease, relativePath: "/not-the-current-cgroup" },
        "/bin/sh",
        ["-c", 'printf executed > "$0"', outputPath],
      );
      NodeFS.rmSync(outputPath);
      const mismatchResult = NodeChildProcess.spawnSync(mismatch.command, mismatch.args, {
        encoding: "utf8",
      });
      expect(mismatchResult.status, mismatchResult.stderr).toBe(126);
      expect(NodeFS.existsSync(outputPath)).toBe(false);

      const missingTarget = AcpProcessTree.wrapCommandForLinuxCgroup(
        lease,
        "/nonexistent-t3-probe",
        [],
      );
      const missingTargetResult = NodeChildProcess.spawnSync(
        missingTarget.command,
        missingTarget.args,
        {
          encoding: "utf8",
        },
      );
      expect(missingTargetResult.status, missingTargetResult.stderr).toBe(125);
      // dash runs EXIT traps after failed exec; bash does not, so exercise both.
      const missingTargetBash = NodeChildProcess.spawnSync("bash", missingTarget.args, {
        encoding: "utf8",
      });
      if ((missingTargetBash.error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
        expect(missingTargetBash.status, missingTargetBash.stderr).toBe(125);
        expect(missingTargetBash.stderr).toContain("/nonexistent-t3-probe");
      }
    } finally {
      packagedExecPath.mockRestore();
      NodeFS.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("sends TERM only to the exact captured root while it remains in the child cgroup", () => {
    const fixture = makeController({
      processes: [server(), identity(100, process.pid, 100, 100, "owned")],
    });
    const ownedRoot: AcpProcessTree.AcpOwnedPosixProcess = {
      ...identity(100, process.pid, 100, 100, "owned"),
      parentExecutable: server().executable,
      parentStartTime: server().startTime,
    };
    const root: AcpProcessTree.AcpPosixOwnershipRoot = {
      captureAttempted: true,
      value: ownedRoot,
    };
    const lease: AcpProcessTree.AcpLinuxCgroupLease = {
      contains: () => true,
      exists: () => true,
      path: "/test/t3-acp-root",
      relativePath: "/test/t3-acp-root",
      kill: () => undefined,
      populated: () => true,
      remove: () => undefined,
    };
    AcpProcessTree.signalLinuxCgroupRootTerm({ controller: fixture.controller, lease, root });
    expect(fixture.signals).toEqual(["process:100:SIGTERM"]);

    const reused = makeController({
      processes: [server(), identity(100, process.pid, 100, 100, "reused")],
    });
    AcpProcessTree.signalLinuxCgroupRootTerm({ controller: reused.controller, lease, root });
    expect(reused.signals).toEqual([]);

    const migrated = makeController({
      processes: [server(), identity(100, process.pid, 100, 100, "owned")],
    });
    AcpProcessTree.signalLinuxCgroupRootTerm({
      controller: migrated.controller,
      lease: { ...lease, contains: () => false },
      root,
    });
    expect(migrated.signals).toEqual([]);
  });

  it.live("keeps ownership across a fork-before-exec executable transition", () =>
    Effect.gen(function* () {
      const beforeExec = { ...identity(110, 100, 110, 110), executable: "/provider/fork" };
      const fixture = makeController({
        processes: [server(), identity(100, process.pid, 100, 100), beforeExec],
      });
      const frontier = new Map<number, AcpProcessTree.AcpOwnedPosixProcess>();
      const childQueues = new Map<number, Array<number>>();
      const ledger = new Map<string, AcpProcessTree.AcpOwnedPosixProcess>();
      const root: AcpProcessTree.AcpPosixOwnershipRoot = { value: undefined };
      AcpProcessTree.observePosixOwnershipLedger({
        childQueues,
        controller: fixture.controller,
        frontier,
        ledger,
        root,
        rootPid: 100,
      });
      fixture.processes.set(110, { ...beforeExec, executable: "/usr/bin/bash" });
      AcpProcessTree.observePosixOwnershipLedger({
        childQueues,
        controller: fixture.controller,
        frontier,
        ledger,
        root,
        rootPid: 100,
      });

      expect([...ledger.values()].find((process) => process.pid === 110)?.executable).toBe(
        "/usr/bin/bash",
      );
      yield* AcpProcessTree.terminatePosixOwnedProcessTree({
        controller: fixture.controller,
        grace: 0,
        ledger,
        rootPid: 100,
      });
      expect(fixture.signals).toContain("process:110:SIGTERM");
      expect(fixture.processes.has(110)).toBe(false);
    }),
  );

  it("forgets exited children, but keeps the root and reparented grandchildren", () => {
    const root = identity(100, process.pid, 100, 100);
    const fixture = makeController({ processes: [server(), root] });
    const observation = {
      childQueues: new Map<number, Array<number>>(),
      controller: fixture.controller,
      frontier: new Map<number, AcpProcessTree.AcpOwnedPosixProcess>(),
      ledger: new Map<string, AcpProcessTree.AcpOwnedPosixProcess>(),
      root: { value: undefined } satisfies AcpProcessTree.AcpPosixOwnershipRoot,
      rootPid: 100,
    };
    const ownedPids = () => [...observation.ledger.values()].map((owned) => owned.pid);
    fixture.processes.set(110, identity(110, 100, 110, 110));
    fixture.processes.set(111, identity(111, 110, 111, 111));
    // Each pass reaches one generation further.
    AcpProcessTree.observePosixOwnershipLedger(observation);
    AcpProcessTree.observePosixOwnershipLedger(observation);
    fixture.processes.delete(110);
    fixture.processes.set(111, identity(111, 1, 111, 111));
    for (let pid = 1_000; pid < 1_500; pid += 1) {
      fixture.processes.set(pid, identity(pid, 100, pid, pid));
      AcpProcessTree.observePosixOwnershipLedger(observation);
      fixture.processes.delete(pid);
    }
    AcpProcessTree.observePosixOwnershipLedger(observation);
    expect(ownedPids().toSorted()).toEqual([100, 111]);

    fixture.processes.delete(100);
    AcpProcessTree.observePosixOwnershipLedger(observation);
    expect(ownedPids().toSorted()).toEqual([100, 111]);
  });

  it("keeps an owned process whose identity could not be read", () => {
    const fixture = makeController({
      processes: [server(), identity(100, process.pid, 100, 100), identity(110, 100, 110, 110)],
    });
    let unreadable = false;
    const observation = {
      childQueues: new Map<number, Array<number>>(),
      controller: {
        ...fixture.controller,
        identity: (pid: number) => {
          if (unreadable) throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
          return fixture.controller.identity(pid);
        },
      },
      frontier: new Map<number, AcpProcessTree.AcpOwnedPosixProcess>(),
      ledger: new Map<string, AcpProcessTree.AcpOwnedPosixProcess>(),
      root: { value: undefined } satisfies AcpProcessTree.AcpPosixOwnershipRoot,
      rootPid: 100,
    };
    AcpProcessTree.observePosixOwnershipLedger(observation);
    unreadable = true;
    expect(() => AcpProcessTree.observePosixOwnershipLedger(observation)).toThrow("too many");
    unreadable = false;
    fixture.processes.set(111, identity(111, 110, 111, 111));
    AcpProcessTree.observePosixOwnershipLedger(observation);
    expect([...observation.ledger.values()].map((owned) => owned.pid)).toEqual([100, 110, 111]);
  });

  it.live("skips the rest of the grace once the cgroup is empty", () =>
    Effect.gen(function* () {
      const states = [true, false];
      const lease: AcpProcessTree.AcpLinuxCgroupLease = {
        contains: () => false,
        exists: () => true,
        path: "/test/t3-acp-exited",
        relativePath: "/test/t3-acp-exited",
        kill: () => undefined,
        populated: () => states.shift() ?? false,
        remove: () => undefined,
      };
      // Sleeping through the hour would time this test out.
      yield* AcpProcessTree.awaitLinuxCgroupExit(lease, "1 hour");
      expect(states).toEqual([]);
    }),
  );

  it("never adopts a replacement PID after initial root capture failed", () => {
    const fixture = makeController({ processes: [server()] });
    const frontier = new Map<number, AcpProcessTree.AcpOwnedPosixProcess>();
    const childQueues = new Map<number, Array<number>>();
    const ledger = new Map<string, AcpProcessTree.AcpOwnedPosixProcess>();
    const root: AcpProcessTree.AcpPosixOwnershipRoot = { value: undefined };
    const capture = () => {
      try {
        AcpProcessTree.observePosixOwnershipLedger({
          childQueues,
          controller: fixture.controller,
          frontier,
          ledger,
          root,
          rootPid: 100,
        });
        return undefined;
      } catch (error) {
        return error;
      }
    };
    expect(capture()).toMatchObject({
      detail: "ACP process 100 exited before its ownership ledger was captured",
    });
    fixture.processes.set(100, identity(100, process.pid, 100, 100, "reused"));
    expect(capture()).toMatchObject({
      detail: "ACP process 100 exited before its ownership ledger was captured",
    });
    expect(ledger.size).toBe(0);
  });

  it.live("rotates more than 64 live parents without scanning retained tombstones", () =>
    Effect.gen(function* () {
      // Use a different synthetic parent group; the fixture shares the runner's real group, which cleanup skips.
      const parentPidBase = process.pid < 500_000 ? 500_000 : 1_000;
      const parents = Array.from({ length: 130 }, (_, index) =>
        identity(parentPidBase + index, 100, parentPidBase + index, parentPidBase + index),
      );
      let childListReads = 0;
      let identityCalls = 0;
      let snapshotCalls = 0;
      const fixture = makeController({
        processes: [server(), identity(100, process.pid, 100, 100)],
      });
      const controller: AcpProcessTree.AcpPosixProcessTreeController = {
        ...fixture.controller,
        childPidsOf: (pid) => {
          childListReads += 1;
          return fixture.controller.childPidsOf(pid);
        },
        identity: (pid) => {
          identityCalls += 1;
          return fixture.controller.identity(pid);
        },
        snapshot: () => {
          snapshotCalls += 1;
          return fixture.controller.snapshot();
        },
      };
      const frontier = new Map<number, AcpProcessTree.AcpOwnedPosixProcess>();
      const childQueues = new Map<number, Array<number>>();
      const ledger = new Map<string, AcpProcessTree.AcpOwnedPosixProcess>();
      const root: AcpProcessTree.AcpPosixOwnershipRoot = { value: undefined };
      for (let index = 0; index < 5_000; index += 1) {
        const tombstone = identity(100_000 + index, 1, 100_000 + index, 100_000 + index);
        ledger.set(`${tombstone.pid}:${tombstone.startTime}`, {
          ...tombstone,
          parentExecutable: undefined,
          parentStartTime: "",
        });
      }
      AcpProcessTree.observePosixOwnershipLedger({
        childQueues,
        controller,
        frontier,
        ledger,
        root,
        rootPid: 100,
      });
      for (const parent of parents) {
        fixture.processes.set(parent.pid, parent);
        fixture.processes.set(
          parent.pid + 10_000,
          identity(parent.pid + 10_000, parent.pid, parent.pgid, parent.sid),
        );
      }
      let passes = 0;
      while (
        !parents.every((parent) =>
          [...ledger.values()].some((owned) => owned.pid === parent.pid + 10_000),
        ) &&
        passes < 40
      ) {
        childListReads = 0;
        identityCalls = 0;
        AcpProcessTree.observePosixOwnershipLedger({
          childQueues,
          controller,
          frontier,
          ledger,
          maxProcesses: 64,
          root,
          rootPid: 100,
        });
        expect(identityCalls + childListReads).toBeLessThanOrEqual(64);
        passes += 1;
      }

      const missing = parents.filter(
        (parent) => ![...ledger.values()].some((owned) => owned.pid === parent.pid + 10_000),
      );
      expect(missing, `missing after ${passes} passes`).toEqual([]);
      expect(passes).toBeGreaterThan(2);
      yield* AcpProcessTree.terminatePosixOwnedProcessTree({
        controller,
        grace: 0,
        ledger,
        rootPid: 100,
      });
      expect(snapshotCalls).toBe(10);
      expect(fixture.processes.size).toBe(1);
    }),
  );

  it.live("terminates nested owned groups bottom-up and catches a TERM fork race", () =>
    Effect.gen(function* () {
      let forked = false;
      const fixture = makeController({
        processes: [
          server(),
          identity(100, process.pid, 100, 100),
          identity(110, 100, 110, 110),
          identity(115, 110, 115, 110),
          identity(120, 110, 120, 120),
          identity(121, 120, 120, 120),
        ],
        onProcess: (processes, pid, signal) => {
          if (signal === "SIGTERM" && pid === 121 && !forked) {
            forked = true;
            processes.set(122, identity(122, 110, 122, 122));
          }
          processes.delete(pid);
        },
      });

      yield* AcpProcessTree.terminatePosixOwnedProcessTree({
        controller: fixture.controller,
        grace: 0,
        rootPid: 100,
      });

      expect(fixture.processes.has(100)).toBe(false);
      expect(fixture.processes.has(122)).toBe(false);
      expect(fixture.signals.indexOf("process:121:SIGTERM")).toBeLessThan(
        fixture.signals.indexOf("process:120:SIGTERM"),
      );
      expect(fixture.signals.indexOf("process:115:SIGTERM")).toBeLessThan(
        fixture.signals.indexOf("process:110:SIGTERM"),
      );
    }),
  );

  it.live("falls back to exact PIDs for unknown group members and a missing leader", () =>
    Effect.gen(function* () {
      const unrelated = identity(999, 1, 110, 110, "unrelated");
      const fixture = makeController({
        processes: [
          server(),
          identity(100, process.pid, 100, 100),
          identity(110, 100, 110, 110),
          identity(111, 110, 110, 110),
          unrelated,
        ],
        onProcess: (processes, pid) => {
          processes.delete(pid);
          if (pid === 111) processes.delete(110);
        },
      });

      yield* AcpProcessTree.terminatePosixOwnedProcessTree({
        controller: fixture.controller,
        grace: 0,
        rootPid: 100,
      });

      expect(fixture.signals).toContain("process:111:SIGTERM");
      expect(fixture.processes.get(999)).toEqual(unrelated);
    }),
  );

  it.live("re-admits a still-owned child after PID reuse and never signals the T3 session", () =>
    Effect.gen(function* () {
      const reused = identity(110, 100, 110, 110, "reused");
      const fixture = makeController({
        processes: [
          server(),
          identity(100, process.pid, 100, 100),
          identity(110, 100, 110, 110, "owned"),
          identity(120, 100, 120, process.pid),
        ],
        onProcess: (processes, pid) => {
          if (pid === 110) processes.set(110, reused);
          else processes.delete(pid);
        },
      });

      const result = yield* Effect.exit(
        AcpProcessTree.terminatePosixOwnedProcessTree({
          controller: fixture.controller,
          grace: 0,
          rootPid: 100,
        }),
      );

      expect(Exit.isFailure(result)).toBe(true);
      expect(fixture.processes.get(110)).toEqual(reused);
      expect(
        fixture.signals.filter((entry) => entry.startsWith("process:110:")).length,
      ).toBeGreaterThan(0);
      expect(fixture.signals.some((entry) => entry.includes(":120:"))).toBe(false);
    }),
  );

  it.live("does not treat zombie residual entries as teardown survivors", () =>
    Effect.gen(function* () {
      expect(AcpProcessTree.posixProcessIsZombie({ ...identity(1, 0, 1, 1), state: "Z" })).toBe(
        true,
      );
      expect(AcpProcessTree.posixProcessIsZombie({ ...identity(1, 0, 1, 1), state: "S" })).toBe(
        false,
      );
      const withoutState: AcpProcessTree.AcpPosixProcessIdentity = {
        executable: "/proc/1/exe",
        pgid: 1,
        pid: 1,
        ppid: 0,
        sid: 1,
        startTime: "1",
      };
      expect(AcpProcessTree.posixProcessIsZombie(withoutState)).toBe(false);

      const root = identity(100, process.pid, 100, 100);
      const zombieChild = identity(110, 100, 110, 110, "110", "Z");
      const fixture = makeController({
        processes: [server(), root, zombieChild],
        onProcess: (processes, pid) => {
          // Kill leaves a zombie with the same pid/starttime until reaped.
          const current = processes.get(pid);
          if (current === undefined) return;
          processes.set(pid, { ...current, state: "Z" });
        },
      });
      yield* AcpProcessTree.terminatePosixOwnedProcessTree({
        controller: fixture.controller,
        grace: 0,
        rootPid: 100,
      });
      expect(fixture.processes.get(100)?.state).toBe("Z");
      expect(fixture.processes.get(110)?.state).toBe("Z");
    }),
  );

  it("admits a live child after a free PID was previously reserved by a dead entry", () => {
    const staleChild: AcpProcessTree.AcpOwnedPosixProcess = {
      ...identity(200, 100, 200, 200, "stale-child"),
      parentExecutable: `/proc/100/exe`,
      parentStartTime: "100",
    };
    const liveChild = identity(200, 100, 200, 200, "live-child");
    const root = identity(100, process.pid, 100, 100);
    const ownedRoot: AcpProcessTree.AcpOwnedPosixProcess = {
      ...root,
      parentExecutable: `/proc/${process.pid}/exe`,
      parentStartTime: "server",
    };
    const ledger = new Map<string, AcpProcessTree.AcpOwnedPosixProcess>([
      [`100:${root.startTime}`, ownedRoot],
      [`200:${staleChild.startTime}`, staleChild],
    ]);
    const controller = makeController({
      processes: [server(), root],
    }).controller;

    AcpProcessTree.capturePosixOwnershipLedger({
      controller,
      ledger,
      rootPid: 100,
      table: [root],
    });
    expect([...ledger.values()].some((entry) => entry.pid === 200)).toBe(false);

    AcpProcessTree.capturePosixOwnershipLedger({
      controller: makeController({ processes: [server(), root, liveChild] }).controller,
      ledger,
      rootPid: 100,
      table: [root, liveChild],
    });

    const admitted = [...ledger.values()].find((entry) => entry.pid === 200);
    expect(admitted?.startTime).toBe("live-child");
  });

  it.live("signals children forked under a still-live parent during the same pass", () =>
    Effect.gen(function* () {
      let forked = false;
      const fixture = makeController({
        processes: [
          server(),
          identity(100, process.pid, 100, 100),
          identity(110, 100, 110, 110),
          identity(111, 110, 111, 111),
        ],
        onProcess: (processes, pid) => {
          if (pid === 111 && !forked) {
            forked = true;
            processes.set(112, identity(112, 110, 112, 112));
          }
          processes.delete(pid);
        },
      });

      yield* AcpProcessTree.terminatePosixOwnedProcessTree({
        controller: fixture.controller,
        grace: 0,
        rootPid: 100,
      });

      expect(forked).toBe(true);
      expect(fixture.processes.has(112)).toBe(false);
      expect(fixture.signals.some((entry) => entry.startsWith("process:112:"))).toBe(true);
    }),
  );

  it.live("detects an owned child first observed in the final survivor snapshot", () =>
    Effect.gen(function* () {
      const lateChild = identity(111, 110, 111, 111);
      const fixture = makeController({
        processes: [server(), identity(100, process.pid, 100, 100), identity(110, 100, 110, 110)],
        onProcess: (processes, pid) => {
          if (pid !== 110) processes.delete(pid);
        },
      });
      let snapshotCalls = 0;
      const controller: AcpProcessTree.AcpPosixProcessTreeController = {
        ...fixture.controller,
        snapshot: () => {
          snapshotCalls += 1;
          if (snapshotCalls === 6) fixture.processes.set(lateChild.pid, lateChild);
          return fixture.controller.snapshot();
        },
      };

      const error = yield* Effect.flip(
        AcpProcessTree.terminatePosixOwnedProcessTree({
          controller,
          discoveryPasses: 2,
          grace: 0,
          rootPid: 100,
        }),
      );

      expect(snapshotCalls).toBe(6);
      expect(error.detail).toContain("110, 111");
    }),
  );

  it.live("reports an unreadable final survivor snapshot as a typed failure", () =>
    Effect.gen(function* () {
      const fixture = makeController({
        processes: [server(), identity(100, process.pid, 100, 100)],
      });
      let snapshotCalls = 0;
      const error = yield* Effect.flip(
        AcpProcessTree.terminatePosixOwnedProcessTree({
          controller: {
            ...fixture.controller,
            snapshot: () => {
              snapshotCalls += 1;
              if (snapshotCalls === 6) throw new Error("proc is unavailable");
              return fixture.controller.snapshot();
            },
          },
          discoveryPasses: 2,
          grace: 0,
          rootPid: 100,
        }),
      );
      expect(snapshotCalls).toBe(6);
      expect(AcpProcessTree.isAcpProcessGroupTerminationError(error)).toBe(true);
      expect(error.detail).toBe("Failed to snapshot ACP process tree 100");
    }),
  );

  it.live("retains the ledger across root exit and an explicit failure for finalizer retry", () =>
    Effect.gen(function* () {
      let ignoreSignals = true;
      const ledger = new Map<string, AcpProcessTree.AcpOwnedPosixProcess>();
      const frontier = new Map<number, AcpProcessTree.AcpOwnedPosixProcess>();
      const childQueues = new Map<number, Array<number>>();
      const root: AcpProcessTree.AcpPosixOwnershipRoot = { value: undefined };
      const fixture = makeController({
        processes: [
          server(),
          identity(100, process.pid, 100, 100),
          identity(110, 100, 110, 110),
          identity(111, 110, 110, 110),
        ],
        onProcess: (processes, pid) => {
          if (ignoreSignals && pid === 100) processes.delete(100);
          if (!ignoreSignals) processes.delete(pid);
        },
      });
      AcpProcessTree.observePosixOwnershipLedger({
        childQueues,
        controller: fixture.controller,
        frontier,
        ledger,
        root,
        rootPid: 100,
      });

      const explicit = yield* Effect.exit(
        AcpProcessTree.terminatePosixOwnedProcessTree({
          controller: fixture.controller,
          grace: 0,
          ledger,
          rootPid: 100,
        }),
      );
      expect(Exit.isFailure(explicit)).toBe(true);
      expect(fixture.processes.has(100)).toBe(false);
      expect(fixture.processes.has(111)).toBe(true);

      fixture.processes.set(112, identity(112, 110, 112, 112));
      AcpProcessTree.observePosixOwnershipLedger({
        childQueues,
        controller: fixture.controller,
        frontier,
        ledger,
        root,
        rootPid: 100,
      });
      ignoreSignals = false;
      yield* AcpProcessTree.terminatePosixOwnedProcessTree({
        controller: fixture.controller,
        grace: 0,
        ledger,
        rootPid: 100,
      });
      expect(fixture.processes.has(110)).toBe(false);
      expect(fixture.processes.has(111)).toBe(false);
      expect(fixture.processes.has(112)).toBe(false);
    }),
  );

  it.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "snapshots /proc when a process exits while its entry is being typed",
    () => {
      const fs = NodeModule.createRequire(import.meta.url)("node:fs") as typeof NodeFS;
      const realReaddirSync = fs.readdirSync;
      // Node lstat()s a dirent of unknown type; a process that exits meanwhile makes it throw.
      fs.readdirSync = ((path: NodeFS.PathLike, options?: unknown) => {
        if (path === "/proc" && typeof options === "object" && options !== null) {
          throw Object.assign(new Error("ENOENT: no such file or directory, lstat '/proc/4563'"), {
            code: "ENOENT",
            syscall: "lstat",
            path: "/proc/4563",
          });
        }
        return Reflect.apply(realReaddirSync, fs, [path, options]);
      }) as typeof NodeFS.readdirSync;
      NodeModule.syncBuiltinESMExports();
      try {
        const snapshot = AcpProcessTree.makePosixProcessTreeController("linux").snapshot();
        expect(snapshot.some((entry) => entry.pid === process.pid)).toBe(true);
      } finally {
        fs.readdirSync = realReaddirSync;
        NodeModule.syncBuiltinESMExports();
      }
    },
  );

  it("fails closed where a stable POSIX identity provider is unavailable", () => {
    try {
      AcpProcessTree.makePosixProcessTreeController("darwin");
      throw new Error("Expected Darwin process ownership to fail closed");
    } catch (error) {
      expect(error).toMatchObject({
        detail: "Detached ACP descendant ownership is unsupported on darwin",
      });
    }
  });
});
