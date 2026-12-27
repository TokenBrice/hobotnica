import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as ServerConfig from "../config.ts";
import * as DocumentText from "./DocumentText.ts";
import { extractDocumentText } from "./documentTextWorker.ts";
import * as Cleanup from "../orchestration-v2/ResourceCleanupService.ts";
import * as PreviewManager from "../preview/Manager.ts";
import { docxFixture, officeFixture } from "../testUtils/officeFixture.ts";
import { appendUserInputAttachmentPaths } from "./userInputAttachments.ts";
import { configTest } from "../testUtils/layers.ts";

vi.mock("node:child_process", { spy: true });

const layer = Layer.merge(configTest("t3-answer-paths-"), DocumentText.layer).pipe(
  Layer.provideMerge(NodeServices.layer),
);
// Assert real CLI sidecar parity on representative and limit-sized documents per format family.
const assertCliSidecarParity = (path: string, content: string) =>
  Effect.gen(function* () {
    const documents = yield* DocumentText.DocumentText;
    expect(yield* documents.ensure(path)).toBe(path + ".txt");
    expect(yield* DocumentText.resolveExtractedTextPath(path)).toBe(path + ".txt");
    expect(NodeFS.readFileSync(path + ".txt", "utf8")).toBe(content);
  });
const attachment = {
  type: "file" as const,
  id: "thread-1-00000000-0000-4000-8000-0000000000aa-txt",
  name: 'spec "final".txt',
  mimeType: "text/plain",
  sizeBytes: 4,
};
describe("question answer paths", () => {
  it.effect.each([false, true])(
    "keeps unrelated files available during extraction (failure: %s)",
    (failure) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = NodePath.join(config.attachmentsDir, "blocked.docx");
        const cached = NodePath.join(config.attachmentsDir, "cached.docx");
        NodeFS.writeFileSync(path, failure ? "invalid document" : docxFixture("Available"));
        NodeFS.writeFileSync(cached + ".txt", "Cached text");
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let reads = 0;
        yield* Effect.gen(function* () {
          const documents = yield* DocumentText.DocumentText;
          const extraction = yield* documents.ensure(path).pipe(Effect.forkChild);
          yield* Deferred.await(started);
          const duplicate = yield* documents.ensure(path).pipe(Effect.forkChild);
          expect(yield* documents.ensure(path + ".png")).toBeUndefined();
          expect(yield* documents.ensure(path + ".pdf")).toBeUndefined();
          expect(yield* documents.ensure(cached)).toBe(cached + ".txt");
          expect(NodeFS.readFileSync(cached + ".txt", "utf8")).toBe("Cached text");
          yield* Deferred.succeed(release, undefined);
          const expected = failure ? undefined : path + ".txt";
          expect(yield* Fiber.join(extraction)).toBe(expected);
          expect(yield* Fiber.join(duplicate)).toBe(expected);
          expect(yield* documents.ensure(path)).toBe(expected);
          expect(reads).toBe(1);
          if (failure) {
            NodeFS.writeFileSync(path + ".txt", "Recovered text");
            expect(yield* documents.ensure(path)).toBe(path + ".txt");
            expect(NodeFS.readFileSync(path + ".txt", "utf8")).toBe("Recovered text");
          } else expect(NodeFS.readFileSync(path + ".txt", "utf8")).toBe("Available");
        }).pipe(
          Effect.provide(Layer.fresh(DocumentText.layer)),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            stat: (file) =>
              file === path
                ? Effect.gen(function* () {
                    reads++;
                    yield* Deferred.succeed(started, undefined);
                    yield* Deferred.await(release);
                    return yield* fs.stat(file);
                  })
                : fs.stat(file),
          }),
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect.each(["interrupted", "failed"])(
    "extracts two documents at once and frees a slot when one is %s",
    (outcome) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const [first, second, third] = ["first", "second", "third"].map((name) =>
          NodePath.join(config.attachmentsDir, `${name}.docx`),
        );
        NodeFS.writeFileSync(first!, docxFixture("First"));
        NodeFS.writeFileSync(second!, "invalid document");
        NodeFS.writeFileSync(third!, docxFixture("Third"));
        const started = yield* Queue.unbounded<string>();
        const releases = new Map<string, Deferred.Deferred<void>>();
        for (const path of [first!, second!, third!])
          releases.set(path, yield* Deferred.make<void>());
        yield* Effect.gen(function* () {
          const documents = yield* DocumentText.DocumentText;
          const leaving = yield* documents.ensure(first!).pipe(Effect.forkChild);
          const staying = yield* documents.ensure(first!).pipe(Effect.forkChild);
          const freed = yield* documents.ensure(second!).pipe(Effect.forkChild);
          expect(new Set([yield* Queue.take(started), yield* Queue.take(started)])).toEqual(
            new Set([first, second]),
          );
          const waiting = yield* documents.ensure(third!).pipe(Effect.forkChild);
          yield* Fiber.interrupt(leaving);
          if (outcome === "interrupted") yield* Fiber.interrupt(freed);
          else {
            yield* Deferred.succeed(releases.get(second!)!, undefined);
            expect(yield* Fiber.join(freed)).toBeUndefined();
          }
          expect(yield* Queue.take(started)).toBe(third);
          yield* Deferred.succeed(releases.get(first!)!, undefined);
          yield* Deferred.succeed(releases.get(third!)!, undefined);
          expect(yield* Fiber.join(staying)).toBe(first + ".txt");
          expect(yield* Fiber.join(waiting)).toBe(third + ".txt");
          expect(yield* Queue.size(started)).toBe(0);
          expect(NodeFS.existsSync(second + ".txt")).toBe(false);
          expect(
            NodeFS.readdirSync(config.attachmentsDir).filter((file) => file.endsWith(".part")),
          ).toEqual([]);
        }).pipe(
          Effect.provide(Layer.fresh(DocumentText.layer)),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            // An async probe can let `staying` join only after `leaving` cancelled the lookup.
            exists: (file) => Effect.sync(() => NodeFS.existsSync(file)),
            stat: (file) =>
              Effect.gen(function* () {
                yield* Queue.offer(started, file);
                yield* Deferred.await(releases.get(file)!);
                return yield* fs.stat(file);
              }),
          }),
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect("retries a document while its cancelled extraction is still publishing", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = NodePath.join(config.attachmentsDir, "retried.docx");
      NodeFS.writeFileSync(path, docxFixture("Retried"));
      const writing = yield* Deferred.make<void>();
      const writeReleased = yield* Deferred.make<void>();
      const renaming = yield* Deferred.make<void>();
      const renameReleased = yield* Deferred.make<void>();
      let writes = 0;
      let renames = 0;
      yield* Effect.gen(function* () {
        const documents = yield* DocumentText.DocumentText;
        const cancelled = yield* documents.ensure(path).pipe(Effect.forkChild);
        yield* Deferred.await(writing);
        const interrupting = yield* Fiber.interrupt(cancelled).pipe(Effect.forkChild);
        const retry = yield* documents.ensure(path).pipe(Effect.forkChild);
        yield* Deferred.await(renaming);
        yield* Deferred.succeed(writeReleased, undefined);
        yield* Fiber.join(interrupting);
        yield* Deferred.succeed(renameReleased, undefined);
        expect(yield* Fiber.join(retry)).toBe(path + ".txt");
        expect(NodeFS.readFileSync(path + ".txt", "utf8")).toBe("Retried");
        expect(
          NodeFS.readdirSync(config.attachmentsDir).filter((file) => file.endsWith(".part")),
        ).toEqual([]);
      }).pipe(
        Effect.provide(Layer.fresh(DocumentText.layer)),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFileString: (file, data) =>
            Effect.gen(function* () {
              if (++writes === 1) {
                yield* Deferred.succeed(writing, undefined);
                yield* Deferred.await(writeReleased);
              }
              return yield* fs.writeFileString(file, data);
            }),
          rename: (from, to) =>
            Effect.gen(function* () {
              if (++renames === 1) {
                yield* Deferred.succeed(renaming, undefined);
                yield* Deferred.await(renameReleased);
              }
              return yield* fs.rename(from, to);
            }),
        }),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each(["spawn", "stat"])("retries after a transient %s failure expires", (failure) =>
    Effect.acquireUseRelease(
      Effect.promise(async () => {
        const { execFile } = await vi.importActual<typeof NodeChildProcess>("node:child_process");
        const worker = vi.spyOn(NodeChildProcess, "execFile");
        worker.mockImplementationOnce(((
          file: string,
          args: readonly string[],
          options: NodeChildProcess.ExecFileOptionsWithStringEncoding,
          callback: (
            error: NodeChildProcess.ExecFileException | null,
            stdout: string,
            stderr: string,
          ) => void,
        ) => {
          if (failure === "spawn") {
            throw Object.assign(new Error("spawn EAGAIN"), { code: "EAGAIN" });
          }
          const preload = `import fs from 'node:fs/promises';
            import { syncBuiltinESMExports } from 'node:module';
            fs.stat = async () => { throw Object.assign(new Error('stat EAGAIN'), { code: 'EAGAIN' }); };
            syncBuiltinESMExports();`;
          return execFile(
            file,
            ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, ...args],
            options,
            callback,
          );
        }) as typeof NodeChildProcess.execFile);
        return worker;
      }),
      (worker) =>
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const path = NodePath.join(config.attachmentsDir, "retry.docx");
          NodeFS.writeFileSync(path, docxFixture("Available"));
          const documents = yield* DocumentText.DocumentText;
          expect(yield* documents.ensure(path)).toBeUndefined();
          expect(yield* documents.ensure(path)).toBeUndefined();
          expect(worker).toHaveBeenCalledTimes(1);
          expect(NodeFS.existsSync(path + ".txt")).toBe(false);
          yield* TestClock.adjust("1 second");
          expect(yield* documents.ensure(path)).toBe(path + ".txt");
          expect(NodeFS.readFileSync(path + ".txt", "utf8")).toBe("Available");
          expect(worker).toHaveBeenCalledTimes(2);
          expect(yield* documents.ensure(path)).toBe(path + ".txt");
          expect(worker).toHaveBeenCalledTimes(2);
        }).pipe(Effect.provide(layer)),
      (worker) => Effect.sync(() => worker.mockRestore()),
    ),
  );

  it.effect.each(["docx", "xlsx", "pptx"])("caches unchanged %s document rejections", (extension) =>
    Effect.acquireUseRelease(
      Effect.sync(() => vi.spyOn(NodeChildProcess, "execFile")),
      (worker) =>
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const path = NodePath.join(config.attachmentsDir, `invalid.${extension}`);
          NodeFS.writeFileSync(path, "invalid document");
          const documents = yield* DocumentText.DocumentText;
          for (const seconds of [0, 1, 60]) {
            yield* TestClock.adjust(`${seconds} seconds`);
            expect(yield* documents.ensure(path)).toBeUndefined();
            expect(worker).toHaveBeenCalledTimes(1);
            expect(NodeFS.existsSync(path + ".txt")).toBe(false);
          }
        }).pipe(Effect.provide(layer)),
      (worker) => Effect.sync(() => worker.mockRestore()),
    ),
  );

  it.effect("limits the child heap", () =>
    Effect.acquireUseRelease(
      Effect.promise(async () => {
        const { execFile } = await vi.importActual<typeof NodeChildProcess>("node:child_process");
        const probe = vi.spyOn(NodeChildProcess, "execFile");
        probe.mockImplementation(((
          file: string,
          _args: readonly string[],
          options: NodeChildProcess.ExecFileOptionsWithStringEncoding,
          callback: (
            error: NodeChildProcess.ExecFileException | null,
            stdout: string,
            stderr: string,
          ) => void,
        ) =>
          execFile(
            file,
            [
              "-e",
              'process.stdout.write(String(require("node:v8").getHeapStatistics().heap_size_limit))',
            ],
            options,
            callback,
          )) as typeof NodeChildProcess.execFile);
        return probe;
      }),
      () =>
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const path = NodePath.join(config.attachmentsDir, "heap.docx");
          NodeFS.writeFileSync(path, docxFixture("hello"));
          const extracted = yield* Effect.gen(function* () {
            return yield* (yield* DocumentText.DocumentText).ensure(path);
          }).pipe(
            Effect.provide(Layer.fresh(DocumentText.layer)),
            Effect.provideService(HostProcess.Environment, {
              ...process.env,
              NODE_OPTIONS: "--max-old-space-size=1024",
            }),
          );
          expect(extracted).toBe(path + ".txt");
          const heapLimit = Number(NodeFS.readFileSync(path + ".txt", "utf8"));
          expect(heapLimit).toBeGreaterThan(192 * 1024 * 1024);
          // Newer V8 versions reserve up to 192 MiB for the young generation as well.
          expect(heapLimit).toBeLessThanOrEqual(384 * 1024 * 1024);
        }).pipe(Effect.provide(layer)),
      (probe) => Effect.sync(() => probe.mockRestore()),
    ),
  );

  it.effect("extracts Word text once and keeps both readable paths", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const file = {
        ...attachment,
        id: attachment.id.replace(/txt$/, "docx"),
        name: "survey.docx",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      };
      const path = NodePath.join(config.attachmentsDir, `${file.id}.docx`);
      const bytes = docxFixture("Vessel: Larkspur");
      NodeFS.writeFileSync(path, bytes);
      const answers = yield* appendUserInputAttachmentPaths({
        answers: { q: "Read this" },
        attachmentsDir: config.attachmentsDir,
        attachmentsByQuestionId: { q: [file] },
      });
      expect(answers.q).toContain(JSON.stringify(path));
      expect(answers.q).toContain(`text extracted to: ${JSON.stringify(path + ".txt")}`);
      expect(NodeFS.readFileSync(`${path}.txt`, "utf8")).toContain("Vessel: Larkspur");
      expect(NodeFS.readFileSync(path)).toEqual(bytes);
      const before = NodeFS.statSync(path + ".txt").mtimeMs;
      // A changed binary would fail parsing if the cached extraction were not reused.
      NodeFS.writeFileSync(path, "invalid document");
      const documents = yield* DocumentText.DocumentText;
      const results = yield* Effect.all([documents.ensure(path), documents.ensure(path)], {
        concurrency: "unbounded",
      });
      expect(results).toEqual([path + ".txt", path + ".txt"]);
      expect(NodeFS.statSync(path + ".txt").mtimeMs).toBe(before);
      yield* Effect.gen(function* () {
        const cleanup = yield* Cleanup.ResourceCleanupService;
        yield* cleanup.cleanupAttachments([file.id]);
        expect(NodeFS.existsSync(path)).toBe(false);
        expect(NodeFS.existsSync(path + ".txt")).toBe(false);
        NodeFS.writeFileSync(path + ".txt", "orphaned extraction");
        yield* cleanup.cleanupAttachments([file.id]);
        expect(NodeFS.existsSync(path + ".txt")).toBe(false);
      }).pipe(
        Effect.provide(
          Cleanup.layer.pipe(
            Layer.provide(Layer.mergeAll(Layer.mock(PreviewManager.PreviewManager)({}))),
          ),
        ),
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    ["rtf", "application/rtf", String.raw`{\rtf1 Available}`],
    ["odt", "application/vnd.oasis.opendocument.text", "OpenDocument text"],
    ["ods", "application/vnd.oasis.opendocument.spreadsheet", "OpenDocument sheet"],
    ["odp", "application/vnd.oasis.opendocument.presentation", "OpenDocument slides"],
    ["epub", "application/epub+zip", "Book"],
    ["ipynb", "application/x-ipynb+json", '{"cells":[{"cell_type":"markdown","source":"Survey"}]}'],
    ["pdf", "application/pdf", "%PDF-1.7"],
    ["png", "image/png", "PNG"],
    ["ts", "text/typescript", "const value = 42;"],
    ["txt", "text/plain", "Notes"],
  ] as const)(
    "references only the original %s attachment even with an old extraction",
    ([extension, mimeType, content]) =>
      Effect.gen(function* () {
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const file = {
          type: extension === "png" ? ("image" as const) : ("file" as const),
          id: attachment.id.replace(/txt$/, extension),
          name: `original.${extension}`,
          mimeType,
          sizeBytes: content.length,
        };
        const path = NodePath.join(attachmentsDir, `${file.id}.${extension}`);
        NodeFS.writeFileSync(path, content);
        const documents = yield* DocumentText.DocumentText;
        const worker = vi.mocked(NodeChildProcess.execFile);
        const calls = worker.mock.calls.length;
        expect(yield* documents.ensure(path)).toBeUndefined();
        expect(worker).toHaveBeenCalledTimes(calls);
        expect(NodeFS.existsSync(path + ".txt")).toBe(false);
        NodeFS.writeFileSync(path + ".txt", "Old extraction");
        expect(yield* DocumentText.resolveExtractedTextPath(path)).toBeUndefined();
        const answers = yield* appendUserInputAttachmentPaths({
          answers: {},
          attachmentsDir,
          attachmentsByQuestionId: { q: [file] },
        });
        expect(answers.q).toBe(`Attached ${file.type} "${file.name}": ${JSON.stringify(path)}`);
        expect(NodeFS.readFileSync(path, "utf8")).toBe(content);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("preserves corrupt documents and unknown binaries without an extracted path", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      for (const extension of ["docx", "zip"]) {
        const file = {
          ...attachment,
          id: attachment.id.replace(/txt$/, extension),
          name: `broken.${extension}`,
        };
        const path = NodePath.join(config.attachmentsDir, `${file.id}.${extension}`);
        NodeFS.writeFileSync(path, "invalid document");
        const answers = yield* appendUserInputAttachmentPaths({
          answers: {},
          attachmentsDir: config.attachmentsDir,
          attachmentsByQuestionId: { q: [file] },
        });
        expect(answers.q).toContain(JSON.stringify(path));
        expect(answers.q).not.toContain("text extracted");
        expect(NodeFS.existsSync(`${path}.txt`)).toBe(false);
        expect(NodeFS.readFileSync(path, "utf8")).toBe("invalid document");
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("preserves OOXML structure with bounded archives", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const cases: Array<{
        ext: string;
        parts: Record<string, string | Buffer>;
        expected: string[];
        absent?: string[];
        occurrences?: { text: string; count: number };
      }> = [
        {
          ext: "docx",
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Before</w:t></w:r><w:r><w:drawing><w:txbxContent><w:p><w:r><w:t>Box text</w:t></w:r></w:p></w:txbxContent></w:drawing></w:r><w:r><w:t>After</w:t></w:r></w:p></w:body></w:document>',
          },
          expected: ["Before\nBox text\nAfter"],
        },
        // Word stores object layout and field data outside the visible document text.
        {
          ext: "docx",
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="urn:w" xmlns:wp="urn:wp" xmlns:wp14="urn:wp14" xmlns:mc="urn:mc"><w:body><w:p><w:r><w:t>Total cost is </w:t><w:drawing><wp:anchor><wp:positionH><wp:posOffset>1905000</wp:posOffset></wp:positionH><wp:positionV><wp:posOffset>-635</wp:posOffset></wp:positionV><wp14:sizeRelH><wp14:pctWidth>0</wp14:pctWidth></wp14:sizeRelH><wp14:sizeRelV><wp14:pctHeight>0</wp14:pctHeight></wp14:sizeRelV></wp:anchor></w:drawing><w:t>42 EUR.</w:t></w:r></w:p></w:body></w:document>',
          },
          expected: ["Total cost is 42 EUR."],
          absent: ["1905000", "-635", "0042"],
        },
        {
          ext: "docx",
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="urn:w" xmlns:wp="urn:wp" xmlns:wp14="urn:wp14" xmlns:mc="urn:mc"><w:body><w:p><mc:AlternateContent><mc:Choice Requires="cx"><w:drawing><wp:anchor><wp:positionH><wp:posOffset>1905000</wp:posOffset></wp:positionH><wp:positionV><wp:posOffset>-635</wp:posOffset></wp:positionV><wp14:sizeRelH><wp14:pctWidth>0</wp14:pctWidth></wp14:sizeRelH><wp14:sizeRelV><wp14:pctHeight>0</wp14:pctHeight></wp14:sizeRelV></wp:anchor></w:drawing><cx:chart/></mc:Choice><mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t>Chart caption</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:p></w:body></w:document>',
          },
          expected: ["Chart caption"],
          absent: ["1905000", "-635"],
        },
        {
          ext: "docx",
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="urn:w" xmlns:wp="urn:wp" xmlns:wp14="urn:wp14" xmlns:mc="urn:mc"><w:body><w:p><w:r><w:t>As shown </w:t><w:fldChar><w:fldData>RU5ETk9URQ==</w:fldData></w:fldChar><w:t>(Smith 2020) earlier.</w:t></w:r></w:p></w:body></w:document>',
          },
          expected: ["As shown (Smith 2020) earlier."],
          absent: ["RU5ETk9URQ=="],
        },
        {
          ext: "docx",
          parts: {
            "word/document.xml": "<document><p>Readable despite embedded media</p></document>",
            "word/media/black.bmp": "\0".repeat(64 * 1024),
            "word/embeddings/unused.bin": "\0".repeat(33 * 1024 * 1024),
          },
          expected: ["Readable despite embedded media"],
          absent: ["[Extracted text truncated"],
        },
        ...["/word/../word/document2.xml", "word/document2.xml"].map((target) => ({
          ext: "docx",
          parts: {
            "_rels/.rels": `<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="${target}"/></Relationships>`,
            "word/document.xml": "<document><p>Stale draft</p></document>",
            "word/document2.xml": "<document><p>Launch moves to 3 March.</p></document>",
          },
          expected: ["Launch moves to 3 March."],
          absent: ["Stale draft", "[Skipped document part"],
        })),
        {
          ext: "docx",
          parts: {
            "_rels/.rels":
              '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="/WORD/DOCUMENT.XML"/></Relationships>',
            "word/document.xml": "<document><p>Launch moves to 3 March.</p></document>",
          },
          expected: ["Launch moves to 3 March."],
          absent: ["[Skipped document part"],
        },
        ...[false, true].map((deep) => ({
          ext: "docx",
          parts: {
            "word/document.xml": `<document>${deep ? "<div>".repeat(129) + "Lost" + "</div>".repeat(129) : "<p/>".repeat(200_001)}</document>`,
          },
          expected: ["[Extracted text truncated at document extraction limits.]"],
          absent: ["Lost"],
        })),
        ...[false, true].map((rows) => {
          const cell = "<w:tc><w:p><w:t>Repeated value</w:t></w:p></w:tc>";
          const row = `<w:tr>${cell.repeat(rows ? 1 : 513)}</w:tr>`;
          return {
            ext: "docx",
            parts: {
              "word/document.xml": `<w:document><w:tbl>${row.repeat(rows ? 10_001 : 1)}</w:tbl></w:document>`,
            },
            expected: [
              "Repeated value",
              "[Extracted text truncated at document extraction limits.]",
            ],
            occurrences: { text: "Repeated value", count: rows ? 10_000 : 512 },
          };
        }),
        {
          ext: "docx",
          parts: {
            "word/document.xml":
              "<w:document><w:tbl><w:tr><w:tc><w:p>Kept</w:p></w:tc><w:tc><w:p> </w:p></w:tc></w:tr><w:tr><w:tc><w:p> </w:p></w:tc></w:tr></w:tbl></w:document>",
          },
          expected: ["Kept"],
          absent: ["[Extracted text truncated", "\t"],
        },
        ...[false, true].map((rows) => ({
          ext: "xlsx",
          parts: {
            "xl/workbook.xml": '<workbook><sheet name="Limited" r:id="a"/></workbook>',
            "xl/_rels/workbook.xml.rels":
              '<Relationships><Relationship Id="a" Target="worksheets/a.xml"/></Relationships>',
            "xl/worksheets/a.xml": `<worksheet>${rows ? "<row><c><v>7</v></c></row>".repeat(10_001) : '<row><c r="A1"><v>7</v></c><c r="SS1"><v>Beyond</v></c></row>'}</worksheet>`,
          },
          expected: ["7", "[Extracted text truncated at document extraction limits.]"],
          absent: ["Beyond"],
        })),
        {
          ext: "xlsx",
          parts: {
            "xl/workbook.xml": '<workbook><sheet name="Padding" r:id="a"/></workbook>',
            "xl/_rels/workbook.xml.rels":
              '<Relationships><Relationship Id="a" Target="worksheets/a.xml"/></Relationships>',
            "xl/sharedStrings.xml": "<sst><si><t> \n </t></si><si><t>Present</t></si></sst>",
            "xl/worksheets/a.xml": `<worksheet>${'<row><c t="s"><v>0</v></c><c r="XFD1" t="inlineStr"><is><t> \t </t></is></c></row>'.repeat(10_001)}<row><c t="s"><v>0</v></c><c t="s"><v>1</v></c><c r="XFD2"><v> \n </v></c></row></worksheet>`,
          },
          expected: ["Present"],
          absent: ["[Extracted text truncated"],
        },
        ...[false, true].flatMap((bom) =>
          [false, true].map((bigEndian) => {
            const encode = (source: string) => {
              const data = Buffer.from(`${bom ? "\ufeff" : ""}${source}`, "utf16le");
              return bigEndian ? data.swap16() : data;
            };
            return {
              ext: "docx",
              parts: {
                "word/document.xml": encode(
                  '<?xml version="1.0" encoding="UTF-16"?><document><p>UTF-16: café 日本語</p></document>',
                ),
              },
              expected: ["UTF-16: café 日本語"],
              absent: ["[Skipped document part", "[Extracted text truncated"],
            };
          }),
        ),
        ...["pptx", "xlsx"].map((ext) => ({
          ext,
          parts:
            ext === "pptx"
              ? {
                  "ppt/presentation.xml":
                    '<presentation><sldIdLst><sldId r:id="bad"/><sldId r:id="good"/></sldIdLst></presentation>',
                  "ppt/_rels/presentation.xml.rels":
                    '<Relationships><Relationship Id="bad" Target="bad.xml"/><Relationship Id="good" Target="good.xml"/></Relationships>',
                  "ppt/bad.xml": "<slide><p>Discard</slide>",
                  "ppt/good.xml": "<slide><p>Healthy part</p></slide>",
                }
              : {
                  "xl/workbook.xml":
                    '<workbook><sheet name="Bad" r:id="bad"/><sheet name="Good" r:id="good"/></workbook>',
                  "xl/_rels/workbook.xml.rels":
                    '<Relationships><Relationship Id="bad" Target="bad.xml"/><Relationship Id="good" Target="good.xml"/></Relationships>',
                  "xl/bad.xml": "<worksheet><row>Discard</worksheet>",
                  "xl/good.xml":
                    '<worksheet><row><c t="inlineStr"><is><t>Healthy part</t></is></c></row></worksheet>',
                },
          expected: [
            "Healthy part",
            `[Skipped document part: ${ext === "pptx" ? "ppt" : "xl"}/bad.xml (missing or invalid XML).]`,
          ],
          absent: ["Discard", "[Extracted text truncated"],
        })),
        {
          ext: "docx",
          parts: {
            "word/document.xml": [
              '<w:document xmlns:w="urn:w" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:q="urn:quiz"><w:body>',
              "<w:p><w:r><w:t>Body</w:t></w:r></w:p>",
              '<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wps:wsp><wps:txbx><w:txbxContent><w:p><w:r><w:t>Callout box</w:t></w:r></w:p><w:p><w:r><w:t>Second line</w:t></w:r></w:p></w:txbxContent></wps:txbx></wps:wsp></w:drawing></mc:Choice><mc:Choice Requires="w14"><w:r><w:t>Callout box</w:t></w:r></mc:Choice><mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t>Callout box</w:t></w:r></w:p><w:p><w:r><w:t>Second line</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p>',
              '<w:p><w:r><w:t xml:space="preserve">Amount due: </w:t></w:r><mc:AlternateContent><mc:Choice Requires="cx"><w:drawing><cx:chart/></w:drawing></mc:Choice><mc:Choice Requires="w15"><w:r><w:t>$75</w:t></w:r><mc:AlternateContent><mc:Choice Requires="w16"><w:r><w:t xml:space="preserve"> USD</w:t></w:r></mc:Choice><mc:Choice Requires="w14"><w:r><w:t xml:space="preserve"> USD</w:t></w:r></mc:Choice></mc:AlternateContent></mc:Choice><mc:Choice Requires="w14"><w:r><w:t>$75</w:t></w:r></mc:Choice><mc:Fallback><w:r><w:t>$75</w:t></w:r></mc:Fallback></mc:AlternateContent><w:r><w:t>.</w:t></w:r></w:p>',
              '<w:p><w:r><w:t>Amount:</w:t></w:r><mc:AlternateContent><mc:Choice Requires="w16"><w:r><w:tab/></w:r></mc:Choice><mc:Choice Requires="w15"><w:r><w:t xml:space="preserve"> </w:t></w:r></mc:Choice><mc:Choice Requires="w14"><w:r><w:t>$75</w:t></w:r></mc:Choice></mc:AlternateContent></w:p>',
              "<w:p><q:AlternateContent><q:Choice><w:r><w:t>Alpha</w:t></w:r></q:Choice><q:Choice><w:r><w:t>Beta</w:t></w:r></q:Choice></q:AlternateContent></w:p>",
              '<w:p><mc:AlternateContent><q:Choice><w:r><w:t>Extension</w:t></w:r></q:Choice><mc:Choice Requires="w14"><w:r><w:t>Invoice</w:t></w:r></mc:Choice></mc:AlternateContent></w:p>',
              "</w:body></w:document>",
            ].join(""),
          },
          expected: [
            "Body\nCallout box\nSecond line",
            "Amount due: $75 USD.",
            "Amount:$75",
            "AlphaBeta",
            "ExtensionInvoice",
          ],
          occurrences: { text: "Callout box", count: 1 },
        },
        {
          ext: "docx",
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="urn:w" xmlns:mc="urn:mc"><w:body><w:p><w:r><mc:AlternateContent><mc:Choice Requires="cx"><w:drawing><cx:chart/></w:drawing></mc:Choice><mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t>Chart caption</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p></w:body></w:document>',
          },
          expected: ["Chart caption"],
        },
        {
          ext: "docx",
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="urn:w" xmlns:wps="urn:wps"><w:body><w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>Report &amp; totals</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>North</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>12</w:t></w:r></w:p><w:p><w:r><w:t>34</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:sdt><w:sdtPr><w:alias w:val="Title"/></w:sdtPr><w:sdtContent><w:tc><w:p><w:r><w:t>Annual report</w:t></w:r></w:p></w:tc></w:sdtContent></w:sdt><w:tc><w:p><w:r><w:t>Draft</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>Before</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Inner</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:r><w:t>After</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Neighbor</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:noBreakHyphen/></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:noBreakHyphen/></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:pPr><w:pPrChange><w:pPr><w:pStyle w:val="Heading2"/></w:pPr></w:pPrChange></w:pPr><w:r><w:t>Demoted</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">Intro. </w:t></w:r><w:r><w:drawing><wps:wsp><wps:txbx><w:txbxContent><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Box title</w:t></w:r></w:p></w:txbxContent></wps:txbx></wps:wsp></w:drawing></w:r></w:p></w:body></w:document>',
          },
          expected: [
            "## Report & totals",
            "North\t12 34",
            "Annual report\tDraft",
            "Before Inner After\tNeighbor\t\u2011\n\u2011\nDemoted\nIntro. \n# Box title",
          ],
        },
        {
          ext: "docx",
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="urn:w"><w:body><w:tbl>' +
              "<w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>C</w:t></w:r></w:p></w:tc></w:tr>" +
              '<w:tr><w:tc><w:p><w:r><w:t>Tail</w:t></w:r></w:p></w:tc><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>End</w:t></w:r></w:p></w:tc></w:tr>' +
              '<w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Merged</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Total</w:t></w:r></w:p></w:tc></w:tr>' +
              '<w:tr><w:tc><w:tcPr><w:gridSpan w:val="0"/></w:tcPr><w:p><w:r><w:t>Zero</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Next</w:t></w:r></w:p></w:tc></w:tr>' +
              '<w:tr><w:trPr><w:gridBefore w:val="1"/></w:trPr><w:tc><w:p><w:r><w:t>500</w:t></w:r></w:p></w:tc></w:tr>' +
              '<w:tr><w:trPr><w:gridBefore w:val="1"/></w:trPr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Span</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Last</w:t></w:r></w:p></w:tc></w:tr>' +
              '<w:tr><w:tc><w:tcPr><w:gridSpan w:val="513"/></w:tcPr><w:p><w:r><w:t>Wide</w:t></w:r></w:p></w:tc></w:tr>' +
              "</w:tbl></w:body></w:document>",
          },
          expected: [
            "A\tB\tC\nTail\tEnd\nMerged\t\tTotal\nZero\tNext\n\t500\n\tSpan\t\tLast\n",
            "[Extracted text truncated at document extraction limits.]",
          ],
          absent: ["Wide"],
        },
        {
          ext: "docx",
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="urn:w"><w:body><w:tbl>' +
              "<w:tr><w:tc><w:p><w:r><w:t>Kept</w:t></w:r></w:p></w:tc></w:tr>" +
              '<w:tr><w:trPr><w:gridBefore w:val="512"/></w:trPr><w:tc><w:p><w:r><w:t>Far</w:t></w:r></w:p></w:tc></w:tr>' +
              "</w:tbl></w:body></w:document>",
          },
          expected: ["Kept\n", "[Extracted text truncated at document extraction limits.]"],
          absent: ["Far"],
        },
        {
          ext: "docx",
          parts: {
            "word/document.xml": [
              '<w:document xmlns:w="urn:w" xmlns:mc="urn:mc"><w:body>',
              '<w:p><w:r><w:t>First</w:t><w:cr/><w:t>Second</w:t><w:br/><w:t>Third</w:t><w:noBreakHyphen/><w:t>party</w:t><mc:AlternateContent><mc:Choice Requires="w"><w:noBreakHyphen/></mc:Choice><mc:Fallback><w:t>‑</w:t></mc:Fallback></mc:AlternateContent><w:t>End</w:t></w:r></w:p>',
              '<w:p><w:r><w:t>Invoice 104</w:t><w:ptab w:alignment="right" w:relativeTo="margin" w:leader="none"/><w:t>$700.00</w:t></w:r></w:p>',
              '<w:p><w:r><w:t>Invoice 105</w:t><mc:AlternateContent><mc:Choice Requires="w"><w:ptab w:alignment="right" w:relativeTo="margin" w:leader="none"/></mc:Choice><mc:Fallback><w:tab/></mc:Fallback></mc:AlternateContent><w:t>$800.00</w:t></w:r></w:p>',
              '<w:p><w:r><w:t>Invoice 106</w:t><mc:AlternateContent><mc:Choice Requires="w"><w:ptab w:alignment="right" w:relativeTo="margin" w:leader="none"/></mc:Choice><mc:Fallback><w:t xml:space="preserve"> total </w:t></mc:Fallback></mc:AlternateContent><w:t>$900.00</w:t></w:r></w:p>',
              "</w:body></w:document>",
            ].join(""),
          },
          expected: [
            "First\nSecond\nThird\u2011party\u2011End\nInvoice 104\t$700.00\nInvoice 105\t$800.00\nInvoice 106 total $900.00",
          ],
        },
        {
          ext: "docx",
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="urn:w"><w:body><w:p><w:r><w:t>Intro</w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> PAGEREF _Toc1 \\h </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t> 3</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p><w:p><w:pPr><w:tabs><w:tab w:val="right" w:pos="9350"/></w:tabs></w:pPr><w:r><w:t xml:space="preserve">Fee </w:t></w:r><w:del><w:r><w:delText>$500</w:delText><w:noBreakHyphen/></w:r></w:del><w:ins><w:r><w:t>$700</w:t></w:r></w:ins><w:moveFrom><w:r><w:t>Moved</w:t></w:r></w:moveFrom><w:r><w:tab/><w:t>due</w:t></w:r></w:p></w:body></w:document>',
          },
          expected: ["Intro 3\nFee $700\tdue"],
          absent: ["PAGEREF", "$500", "Moved", "\u2011"],
        },
        {
          ext: "docx",
          parts: {
            "word/document.xml":
              '<w:document xmlns:w="urn:w" xmlns:m="urn:m"><w:body><w:p><w:r><w:t xml:space="preserve">Opening </w:t></w:r><m:oMath><m:r><m:rPr><m:sty m:val="p"/></m:rPr><w:rPr><w:vanish/></w:rPr><m:t>Formula</m:t></m:r></m:oMath><w:r><w:rPr><w:vanish/></w:rPr><w:t>Omitted</w:t></w:r><w:r><w:rPr><w:vanish w:val="0"/></w:rPr><w:t xml:space="preserve">Zero </w:t></w:r><w:r><w:rPr><w:vanish w:val="false"/></w:rPr><w:t xml:space="preserve">False </w:t></w:r><w:r><w:rPr><w:vanish w:val="off"/></w:rPr><w:t xml:space="preserve">Off </w:t></w:r><w:r><w:rPr><w:vanish w:val="true"/></w:rPr><w:t>Draft</w:t></w:r><w:r><w:rPr><w:vanish w:val="1"/></w:rPr><w:t>Note</w:t></w:r><w:r><w:rPr><w:vanish w:val="on"/></w:rPr><w:t>Aside</w:t></w:r><w:r><w:rPr><w:rPrChange><w:rPr><w:vanish/></w:rPr></w:rPrChange></w:rPr><w:t>Shown</w:t></w:r></w:p></w:body></w:document>',
          },
          expected: ["Opening Zero False Off Shown"],
          absent: ["Omitted", "Draft", "Note", "Aside", "Formula"],
        },
        {
          ext: "docx",
          parts: {
            "word/document.xml": `<w:document><w:body><w:tbl><w:tr><w:tc><w:p><w:r><w:t>${"A".repeat(1_000_000)}</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Later cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>`,
          },
          expected: ["A".repeat(32), "[Extracted text truncated at document extraction limits.]"],
        },
        {
          ext: "xlsx",
          parts: {
            "xl/workbook.xml": '<workbook><sheet name="Formulas" r:id="a"/></workbook>',
            "xl/_rels/workbook.xml.rels":
              '<Relationships><Relationship Id="a" Target="worksheets/a.xml"/></Relationships>',
            "xl/styles.xml": '<styleSheet><cellXfs><xf numFmtId="9"/></cellXfs></styleSheet>',
            "xl/worksheets/a.xml":
              "<worksheet><row><c><f>SUM(11,22)</f><v/></c></row><row><c><f>SUM(33,44)</f><v> \n </v></c></row><row><c><f>SUM(55,66)</f></c></row><row><c><f>SUM(11,22)</f><v>33</v></c><c><f>SUM(0,0)</f><v>0</v></c></row></worksheet>",
          },
          expected: [
            "SUM(11,22)\nSUM(33,44)\nSUM(55,66)",
            "33 [Excel numFmtId=9; date system 1900]\t0 [Excel numFmtId=9; date system 1900]",
          ],
          absent: ["SUM(0,0)", "[Extracted text truncated"],
        },
        {
          ext: "xlsx",
          parts: {
            "xl/workbook.xml": '<workbook><sheet name="Flags" r:id="a"/></workbook>',
            "xl/_rels/workbook.xml.rels":
              '<Relationships><Relationship Id="a" Target="worksheets/a.xml"/></Relationships>',
            "xl/worksheets/a.xml":
              '<worksheet><row><c r="A1" t="b"><v>1</v></c><c r="B1" t="b"><v>0</v></c><c r="C1" t="n"><v>1</v></c><c r="D1" t="b"><v>2</v></c></row></worksheet>',
          },
          expected: ["true\tfalse\t1\t2"],
        },
        {
          ext: "xlsx",
          parts: {
            "xl/workbook.xml":
              '<workbook><sheets><sheet name="Inventory" r:id="a"/><sheet name="Budget" r:id="b"/></sheets></workbook>',
            "xl/_rels/workbook.xml.rels":
              '<Relationships><Relationship Id="a" Target="worksheets/second.xml"/><Relationship Id="b" Target="worksheets/first.xml"/><Relationship Id="strings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="../catalog/items.xml"/><Relationship Id="styles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="../Formatting/Cells.xml"/></Relationships>',
            "catalog/items.xml": "<sst><si><t>Lantern</t></si></sst>",
            "formatting/cells.xml":
              '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="9"/><xf numFmtId="164"/></cellXfs></styleSheet>',
            "xl/worksheets/second.xml":
              '<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="C1"><v>37</v></c></row></sheetData></worksheet>',
            "xl/worksheets/first.xml":
              '<worksheet><sheetData><row><c t="inlineStr"><is><t>Ferry</t></is></c><c><v>628</v></c><c s="1"><v>45292</v></c><c s="2"><v>0.25</v></c><c s="3"><v>45293</v></c></row></sheetData></worksheet>',
          },
          expected: [
            "## Sheet: Inventory",
            "Lantern\t\t37",
            "## Sheet: Budget",
            "Ferry\t628",
            "45292 [Excel numFmtId=14; date system 1900]",
            "0.25 [Excel numFmtId=9; date system 1900]",
            "45293 [Excel numFmtId=164; format=yyyy-mm-dd; date system 1900]",
          ],
        },
        {
          ext: "xlsx",
          parts: {
            "_rels/.rels":
              '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="docs/book.xml"/></Relationships>',
            "docs/book.xml": '<workbook><sheets><sheet name="Data" r:id="a"/></sheets></workbook>',
            "docs/_rels/book.xml.rels":
              '<Relationships><Relationship Id="a" Target="sheets/data.xml"/><Relationship Id="strings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="strings.xml"/></Relationships>',
            "docs/strings.xml": "<sst><si><t>Harbor</t></si></sst>",
            "docs/styles.xml":
              '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs></styleSheet>',
            "docs/sheets/data.xml":
              '<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1" s="1"><v>45293</v></c></row></sheetData></worksheet>',
          },
          expected: [
            "## Sheet: Data",
            "Harbor\t45293 [Excel numFmtId=164; format=yyyy-mm-dd; date system 1900]",
          ],
          absent: ["[Skipped document part"],
        },
        {
          ext: "xlsx",
          parts: {
            "xl/workbook.xml": '<workbook><sheet name="Phonetics" r:id="a"/></workbook>',
            "xl/_rels/workbook.xml.rels":
              '<Relationships><Relationship Id="a" Target="worksheets/a.xml"/></Relationships>',
            "xl/sharedStrings.xml":
              '<sst><si><t>東京</t><rPh sb="0" eb="2"><t>とうきょう</t></rPh></si></sst>',
            "xl/worksheets/a.xml":
              '<worksheet><row><c t="s"><v>0</v></c><c t="inlineStr"><is><t>東京</t><rPh sb="0" eb="2"><t>とうきょう</t></rPh></is></c></row></worksheet>',
          },
          expected: ["## Sheet: Phonetics", "東京\t東京"],
          absent: ["とうきょう"],
        },
        {
          ext: "xlsx",
          parts: {
            "xl/workbook.xml": '<workbook><sheet name="Escapes" r:id="a"/></workbook>',
            "xl/_rels/workbook.xml.rels":
              '<Relationships><Relationship Id="a" Target="worksheets/a.xml"/></Relationships>',
            "xl/sharedStrings.xml":
              "<sst><si><t>first_x000D_\nsecond</t></si><si><t>_x005F_x0041_</t></si><si><t>_x005F_x005F_x0041_</t></si><si><r><t>Bold_x000D_</t></r><r><t>_x005F_x000D_</t></r></si><si><t>&amp;_xnothex_ cap_X0041_ _x000d_ tail</t></si></sst>",
            "xl/worksheets/a.xml":
              '<worksheet><row><c t="s"><v>0</v></c><c t="s"><v>1</v></c><c t="s"><v>2</v></c><c t="s"><v>3</v></c><c t="s"><v>4</v></c></row><row><c t="inlineStr"><is><t>_x005F_x005F_</t></is></c><c t="inlineStr"><is><t>first_x000D_second</t></is></c><c t="str"><f>A1</f><v>Total_x000D_due</v></c></row></worksheet>',
          },
          expected: [
            "## Sheet: Escapes\nfirst second\t_x0041_\t_x005F_x0041_\tBold _x000D_\t&_xnothex_ cap_X0041_ tail\n_x005F_\tfirst second\tTotal due",
          ],
        },
        {
          ext: "xlsx",
          parts: {
            "xl/workbook.xml":
              '<workbook><workbookPr date1904="true"/><sheets><sheet name="Dates" r:id="a"/></sheets></workbook>',
            "xl/_rels/workbook.xml.rels":
              '<Relationships><Relationship Id="a" Target="worksheets/dates.xml"/></Relationships>',
            "xl/styles.xml": '<styleSheet><cellXfs><xf numFmtId="14"/></cellXfs></styleSheet>',
            "xl/worksheets/dates.xml":
              "<worksheet><sheetData><row><c><v>1</v></c></row></sheetData></worksheet>",
          },
          expected: ["## Sheet: Dates", "1 [Excel numFmtId=14; date system 1904]"],
        },
        {
          ext: "xlsx",
          parts: {
            "xl/workbook.xml":
              '<workbook><sheets><sheet name="Repeated" r:id="a"/><sheet name="Unneeded" r:id="missing"/></sheets></workbook>',
            "xl/_rels/workbook.xml.rels":
              '<Relationships><Relationship Id="a" Target="worksheets/repeated.xml"/></Relationships>',
            "xl/sharedStrings.xml": `<sst><si><t>${"A".repeat(1_000_000 - "## Sheet: Repeated\n".length)}</t></si></sst>`,
            "xl/worksheets/repeated.xml": `<worksheet><sheetData>${'<row><c t="s"><v>0</v></c><c t="s"><v>0</v></c></row>'.repeat(1_500)}</sheetData></worksheet>`,
          },
          expected: [
            "## Sheet: Repeated",
            "A".repeat(32),
            "[Extracted text truncated at document extraction limits.]",
          ],
        },
        {
          ext: "pptx",
          parts: {
            "ppt/presentation.xml": `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
              xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
              xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main">
              <p:sldIdLst xmlns:links="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
                <p:sldId r:id="b" id="256"/><p:sldId links:id="a" id="257"/>
              </p:sldIdLst>
              <p:extLst><p:ext uri="{521415D9-36F7-43E2-AB2F-B90AF26B5E84}"><p14:sectionLst>
                <p14:section name="Schedule" id="{01F07B81-39E6-4BBB-9B89-66EA253FBD29}">
                  <p14:sldIdLst><p14:sldId id="256"/><p14:sldId id="257"/></p14:sldIdLst>
                </p14:section>
              </p14:sectionLst></p:ext></p:extLst>
            </p:presentation>`,
            "ppt/_rels/presentation.xml.rels":
              '<Relationships><Relationship Id="a" Target="slides/slide1.xml"/><Relationship Id="b" Target="slides/slide2.xml"/></Relationships>',
            "ppt/slides/slide1.xml":
              '<p:sld><a:p><a:r><a:t>Departure</a:t></a:r></a:p><p:timing><p:tnLst><p:par><p:cTn id="1"><p:childTnLst><p:set><p:cBhvr><p:cTn id="2"/><p:tgtEl><p:spTgt spid="2"/></p:tgtEl><p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr><p:to><p:strVal val="visible"/></p:to></p:set></p:childTnLst></p:cTn></p:par></p:tnLst></p:timing></p:sld>',
            "ppt/slides/slide2.xml":
              '<p:sld><a:p><x:timing><a:r><a:t>Juniper Pier</a:t></a:r></x:timing></a:p><mc:AlternateContent><mc:Choice Requires="p14"><p:timing><p:attrName>ppt_x</p:attrName></p:timing></mc:Choice></mc:AlternateContent></p:sld>',
            "ppt/slides/_rels/slide2.xml.rels":
              '<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../notesSlides/ignored.xml"/><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" TargetMode="External" Target="https://example.com/notes.xml"/><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notes7.xml"/></Relationships>',
            "ppt/slides/_rels/slide1.xml.rels":
              '<Relationships><Relationship Type="http://purl.oclc.org/ooxml/officeDocument/relationships/notesSlide" Target="/ppt/notesSlides/notes3.xml"/></Relationships>',
            "ppt/notesSlides/notes7.xml":
              '<p:notes><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>evacuation code ORCHID-81</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="hdr" sz="quarter"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Harbor briefing</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="dt" idx="1"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:fld type="datetime1"><a:t>11/21/2026</a:t></a:fld></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="ftr" sz="quarter" idx="4"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Crew only</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum" sz="quarter" idx="5"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:fld type="slidenum"><a:t>57</a:t></a:fld></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>',
            "ppt/notesSlides/notes3.xml":
              "<p:notes><a:p><a:r><a:t>Board at gate 4</a:t></a:r></a:p></p:notes>",
            "ppt/notesSlides/ignored.xml": "<p:notes><a:p>Unrelated notes</a:p></p:notes>",
          },
          expected: [
            "## Slide 1",
            "Juniper Pier\nNotes:\nevacuation code ORCHID-81",
            "## Slide 2",
            "Departure\nNotes:\nBoard at gate 4",
          ],
          occurrences: { text: "## Slide ", count: 2 },
          absent: [
            "Unrelated notes",
            "Harbor briefing",
            "11/21/2026",
            "Crew only",
            "57",
            "style.visibility",
            "ppt_x",
            "[Skipped document part",
            "[Extracted text truncated",
          ],
        },
        {
          ext: "pptx",
          parts: {
            "ppt/presentation.xml":
              '<presentation><sldIdLst><sldId r:id="a"/></sldIdLst></presentation>',
            "ppt/_rels/presentation.xml.rels":
              '<Relationships><Relationship Id="a" Target="slides/a.xml"/></Relationships>',
            "ppt/slides/a.xml": "<slide><p>Slide text</p></slide>",
            "ppt/slides/_rels/a.xml.rels":
              '<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/empty.xml"/></Relationships>',
            "ppt/notesSlides/empty.xml":
              '<p:notes><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:endParaRPr/></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum" idx="5"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:fld type="slidenum"><a:t>57</a:t></a:fld></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>',
          },
          expected: ["Slide text"],
          absent: ["Notes:", "57"],
        },
        ...[
          { target: "deck/main.xml", prefix: "deck/" },
          { target: "/main.xml", prefix: "" },
        ].map(({ target, prefix }) => ({
          ext: "pptx",
          parts: {
            "_rels/.rels": `<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="${target}"/></Relationships>`,
            [`${prefix}main.xml`]:
              '<presentation><sldIdLst><sldId r:id="a"/></sldIdLst></presentation>',
            [`${prefix}_rels/main.xml.rels`]:
              '<Relationships><Relationship Id="a" Target="slides/one.xml"/></Relationships>',
            [`${prefix}slides/one.xml`]:
              "<p:sld><a:p><a:r><a:t>Harbor launch</a:t></a:r></a:p></p:sld>",
            [`${prefix}slides/_rels/one.xml.rels`]:
              '<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notes/n1.xml"/></Relationships>',
            [`${prefix}notes/n1.xml`]:
              "<p:notes><a:p><a:r><a:t>Check tide table</a:t></a:r></a:p></p:notes>",
          },
          expected: ["## Slide 1", "Harbor launch\nNotes:\nCheck tide table"],
          absent: ["[Skipped document part"],
        })),
        ...[false, true].map((missing) => ({
          ext: "pptx",
          parts: {
            "ppt/presentation.xml":
              '<presentation><sldIdLst><sldId r:id="a"/></sldIdLst></presentation>',
            "ppt/_rels/presentation.xml.rels":
              '<Relationships><Relationship Id="a" Target="slides/a.xml"/></Relationships>',
            "ppt/slides/a.xml": "<slide><p>Slide text</p></slide>",
            "ppt/slides/_rels/a.xml.rels": `<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/${missing ? "missing" : "bad"}.xml"/></Relationships>`,
            "ppt/notesSlides/bad.xml": "<notes><p>Discard broken notes</notes>",
          },
          expected: [
            "Slide text",
            `[Skipped document part: ppt/notesSlides/${missing ? "missing" : "bad"}.xml (missing or invalid XML).]`,
          ],
          absent: ["Discard broken notes", "[Extracted text truncated"],
        })),
        {
          ext: "pptx",
          parts: {
            "ppt/presentation.xml":
              '<presentation><sldIdLst><sldId r:id="a"/><sldId r:id="b"/></sldIdLst></presentation>',
            "ppt/_rels/presentation.xml.rels":
              '<Relationships><Relationship Id="a" Target="slides/a.xml"/><Relationship Id="b" Target="slides/b.xml"/></Relationships>',
            "ppt/slides/a.xml": `<slide><p>${"A".repeat(600_000)}</p></slide>`,
            "ppt/slides/b.xml": "<slide><p>Unneeded slide</p></slide>",
            "ppt/slides/_rels/a.xml.rels":
              '<Relationships><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/a.xml"/></Relationships>',
            "ppt/notesSlides/a.xml": `<notes><p>evacuation code ORCHID-81 ${"B".repeat(600_000)} Unneeded notes</p></notes>`,
          },
          expected: [
            "## Slide 1",
            "A".repeat(32),
            "Notes:\nevacuation code ORCHID-81",
            "B".repeat(32),
            "[Extracted text truncated at document extraction limits.]",
          ],
          absent: ["Unneeded notes", "Unneeded slide", "## Slide 2"],
        },
        {
          ext: "docx",
          parts: {
            "word/document.xml": `<w:document><w:p><w:t>${"A".repeat(1_000_100)}</w:t></w:p><w:p><w:t>Unneeded</w:t></w:p></w:document>`,
          },
          expected: ["A".repeat(32), "[Extracted text truncated at document extraction limits.]"],
          absent: ["Unneeded"],
        },
        {
          ext: "pptx",
          parts: {
            "ppt/presentation.xml":
              '<p:presentation><p:sldIdLst><p:sldId r:id="a"/><p:sldId r:id="missing"/></p:sldIdLst></p:presentation>',
            "ppt/_rels/presentation.xml.rels":
              '<Relationships><Relationship Id="a" Target="slides/slide.xml"/></Relationships>',
            "ppt/slides/slide.xml": `<p:sld><a:p><a:t>${"A".repeat(1_000_100)}</a:t></a:p></p:sld>`,
          },
          expected: [
            "## Slide 1",
            "A".repeat(32),
            "[Extracted text truncated at document extraction limits.]",
          ],
          absent: ["## Slide 2"],
        },
      ];
      const cliParity = new Set<string>();
      for (const [caseIndex, item] of cases.entries()) {
        const path = NodePath.join(config.attachmentsDir, `structure-${caseIndex}.${item.ext}`);
        NodeFS.writeFileSync(path, officeFixture(item.parts));
        const extracted = yield* Effect.promise(() => extractDocumentText(path, `.${item.ext}`));
        let previous = -1;
        for (const expected of item.expected) {
          const index = extracted.indexOf(expected);
          expect(index, `${item.ext}: ${expected} in ${extracted.slice(0, 500)}`).toBeGreaterThan(
            previous,
          );
          previous = index;
        }
        if (item.occurrences)
          expect(extracted.split(item.occurrences.text).length - 1).toBe(item.occurrences.count);
        if (item.absent) for (const absent of item.absent) expect(extracted).not.toContain(absent);
        expect(extracted.length).toBeLessThan(1_000_100);
        expect(extracted.match(/\[Extracted text truncated/g)?.length ?? 0).toBeLessThanOrEqual(1);
        if (!cliParity.has(item.ext)) {
          cliParity.add(item.ext);
          yield* assertCliSidecarParity(path, extracted);
        }
      }
      expect(cliParity).toEqual(new Set(["docx", "xlsx", "pptx"]));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("bounds OOXML archives, input size and extracted text", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const path = NodePath.join(config.attachmentsDir, "limits.docx");
      const bytes = docxFixture("Limits");
      const end = bytes.subarray(-22);
      const central = bytes.subarray(end.readUInt32LE(16));
      end.writeUInt16LE(2049, 8);
      end.writeUInt16LE(2049, 10);
      NodeFS.writeFileSync(path, bytes);
      expect(yield* Effect.promise(() => extractDocumentText(path, ".docx"))).toContain(
        "[Extracted text truncated",
      );
      end.writeUInt16LE(1, 8);
      end.writeUInt16LE(1, 10);
      central.writeUInt16LE(8, 10);
      central.writeUInt32LE(33 * 1024 * 1024, 24);
      NodeFS.writeFileSync(path, bytes);
      expect(yield* Effect.promise(() => extractDocumentText(path, ".docx"))).toContain(
        "[Extracted text truncated",
      );
      NodeFS.writeFileSync(path, docxFixture("x".repeat(999_999) + "🚀 After"));
      const unicodeTruncated = yield* Effect.promise(() => extractDocumentText(path, ".docx"));
      expect(unicodeTruncated).toContain("[Extracted text truncated");
      expect(unicodeTruncated.isWellFormed()).toBe(true);
      expect(unicodeTruncated.startsWith("x".repeat(999_999))).toBe(true);
      NodeFS.writeFileSync(path, docxFixture("First" + " ".repeat(1_000_100) + "Last"));
      const whitespaceTruncated = yield* Effect.promise(() => extractDocumentText(path, ".docx"));
      expect(whitespaceTruncated).toBe(
        "First\n\n[Extracted text truncated at document extraction limits.]",
      );
      yield* assertCliSidecarParity(path, whitespaceTruncated);
      NodeFS.truncateSync(path, 17 * 1024 * 1024);
      yield* Effect.promise(async () => {
        expect(await extractDocumentText(path, ".docx")).toContain("[Extracted text truncated");
      });
    }).pipe(Effect.provide(layer)),
  );
  it.effect("keeps selected values intact and appends an actual readable server path", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const path = NodePath.join(config.attachmentsDir, `${attachment.id}.txt`);
      NodeFS.writeFileSync(path, "spec");
      const original = { q: ["First", "Second"], other: "No file" };
      const answers = yield* appendUserInputAttachmentPaths({
        answers: original,
        attachmentsDir: config.attachmentsDir,
        attachmentsByQuestionId: { q: [attachment] },
      });
      expect(answers.q).toEqual([
        "First",
        "Second",
        `Attached file "spec \\"final\\".txt": ${JSON.stringify(path)}`,
      ]);
      expect(answers.other).toBe("No file");
      expect(original.q).toEqual(["First", "Second"]);
      expect(NodeFS.readFileSync(path, "utf8")).toBe("spec");
      const specialKey = yield* appendUserInputAttachmentPaths({
        answers: {},
        attachmentsDir: config.attachmentsDir,
        attachmentsByQuestionId: { ["__proto__"]: [attachment] },
      });
      expect(Object.keys(specialKey)).toEqual(["__proto__"]);
      expect(specialKey["__proto__"]).toContain(JSON.stringify(path));
    }).pipe(Effect.provide(layer)),
  );
  it.effect("does not send an unavailable attachment path", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const result = yield* appendUserInputAttachmentPaths({
        answers: { q: "" },
        attachmentsDir: config.attachmentsDir,
        attachmentsByQuestionId: { q: [attachment] },
      }).pipe(Effect.result);
      expect(result._tag).toBe("Failure");
    }).pipe(Effect.provide(layer)),
  );
});
