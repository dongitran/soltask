import { describe, expect, it } from "vitest";
import {
  CliError,
  EXIT_AUTH,
  EXIT_CONFLICT,
  EXIT_OK,
  EXIT_RUNTIME,
  EXIT_VALIDATION,
  EXIT_WATCH_STOPPED,
  errorToJson,
  exitCodeForStatus,
} from "../src/errors.js";
import {
  displayText,
  displayWidth,
  emitJson,
  emitJsonLine,
  errOut,
  formatTable,
  formatTimestamp,
  out,
  withOutputSinks,
} from "../src/output.js";
import {
  cellText,
  errorCode,
  errorMessage,
  formatRelativeAge,
  isObject,
  nonEmptyString,
  oneLine,
  parsePositiveInt,
  shellQuoteArg,
  splitCsvList,
  stripControls,
  truncate,
  utcNowIso,
} from "../src/util.js";
import { PROGRAM, PROTOCOL_VERSION, VERSION } from "../src/version.js";

describe("version", () => {
  it("exports program metadata matching package.json", () => {
    expect(PROGRAM).toBe("soltask");
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
    expect(PROTOCOL_VERSION).toBe(1);
  });
});

describe("errors", () => {
  it("maps HTTP statuses to CLI exit codes and formats structured JSON errors", () => {
    expect(EXIT_OK).toBe(0);
    expect(EXIT_WATCH_STOPPED).toBe(5);
    expect(exitCodeForStatus(401)).toBe(EXIT_AUTH);
    expect(exitCodeForStatus(403)).toBe(EXIT_AUTH);
    expect(exitCodeForStatus(409)).toBe(EXIT_CONFLICT);
    expect(exitCodeForStatus(428)).toBe(EXIT_CONFLICT);
    expect(exitCodeForStatus(400)).toBe(EXIT_VALIDATION);
    expect(exitCodeForStatus(422)).toBe(EXIT_VALIDATION);
    expect(exitCodeForStatus(500)).toBe(EXIT_RUNTIME);

    const err = new CliError("Something failed", { exitCode: EXIT_CONFLICT, retryable: true, retryAfter: 5 });
    expect(err.retryable).toBe(true);
    expect(err.retryAfter).toBe(5);
    expect(errorToJson(err)).toEqual({
      ok: false,
      error: "cli_error",
      message: "Something failed",
      exit_code: EXIT_CONFLICT,
      retryable: true,
      retry_after: 5,
    });

    const withCustom = new CliError("Nope", { payload: { error: "   ", detail: 1 }, exitCode: EXIT_VALIDATION });
    expect(errorToJson(withCustom)).toEqual({
      ok: false,
      error: "cli_error",
      detail: 1,
      message: "Nope",
      exit_code: EXIT_VALIDATION,
      retryable: false,
    });
  });
});

describe("util", () => {
  it("handles JSON guards, list parsing, control characters, and truncation", () => {
    expect(isObject({ a: 1 })).toBe(true);
    expect(isObject([1])).toBe(false);
    expect(isObject(null)).toBe(false);
    expect(nonEmptyString("  hi  ")).toBe("hi");
    expect(nonEmptyString("   ")).toBeUndefined();
    expect(nonEmptyString(42)).toBeUndefined();
    expect(cellText(null)).toBe("-");
    expect(cellText(undefined, "n/a")).toBe("n/a");
    expect(cellText(12)).toBe("12");
    expect(cellText({ a: 1 })).toBe('{"a":1}');
    expect(utcNowIso(new Date("2026-06-01T12:34:56.789Z"))).toBe("2026-06-01T12:34:56Z");
    expect(splitCsvList(["a, b", "b,c", " ", ""])).toEqual(["a", "b", "c"]);
    expect(oneLine("hi\n\x1b[31mred")).toBe("hi  [31mred");
    expect(oneLine("a\u061cb\u200ec\u200fd\u202ae\u202ef\u2066g\u2069h")).toBe("abcdefgh");
    expect(oneLine("a\u2028b\u2029c")).toBe("a b c");
    expect(shellQuoteArg("TM-1")).toBe("TM-1");
    expect(shellQuoteArg("backend,security")).toBe("backend,security");
    expect(shellQuoteArg("TM-1; id #")).toBe("'TM-1; id #'");
    expect(shellQuoteArg("needs review")).toBe("'needs review'");
    expect(shellQuoteArg("can't")).toBe("'can'\\''t'");
    expect(shellQuoteArg("$(whoami)")).toBe("'$(whoami)'");
    expect(shellQuoteArg("")).toBe("''");
    expect(stripControls("ok\n\t\x1b[31m")).toBe("ok\n\t[31m");
    expect(stripControls("line1\r\nline2\rspoof\u061c\u200e\u200f\u202a\u202e\u2066\u2069!")).toBe("line1\nline2spoof!");
    expect(truncate("abcdef", 4)).toBe("abc\u2026");
    expect(truncate("abc", 4)).toBe("abc");
    expect(errorCode({ code: "ENOENT" })).toBe("ENOENT");
    expect(errorCode("no")).toBeUndefined();
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage("raw")).toBe("raw");
  });

  it("parses positive integers and formats relative ages", () => {
    expect(parsePositiveInt("limit", "42")).toBe(42);
    expect(() => parsePositiveInt("limit", "0")).toThrow(/positive whole number/);
    expect(() => parsePositiveInt("limit", "-5")).toThrow(/positive whole number/);
    expect(() => parsePositiveInt("limit", "1.5")).toThrow(/positive whole number/);
    expect(() => parsePositiveInt("limit", "abc")).toThrow(/positive whole number/);

    const now = 1_700_000_000;
    expect(formatRelativeAge(now - 2, now)).toBe("just now");
    expect(formatRelativeAge(now + 10, now)).toBe("just now");
    expect(formatRelativeAge(now - 30, now)).toBe("30s ago");
    expect(formatRelativeAge(now - 180, now)).toBe("3m ago");
    expect(formatRelativeAge(now - 7200, now)).toBe("2h ago");
    expect(formatRelativeAge(now - 172_800, now)).toBe("2d ago");
    expect(formatRelativeAge(Number.NaN, now)).toBe("-");
  });
});

describe("output", () => {
  it("routes stdout/stderr through AsyncLocalStorage sinks and formats tables/timestamps", () => {
    const stdoutBuf: string[] = [];
    const stderrBuf: string[] = [];
    withOutputSinks(
      {
        stdout: { write: (c) => stdoutBuf.push(c), isTTY: true },
        stderr: { write: (c) => stderrBuf.push(c) },
      },
      () => {
        out("hello");
        errOut("warn");
        emitJson({ a: 1 });
        emitJsonLine({ b: 2 });
      },
    );
    expect(stdoutBuf).toEqual(["hello\n", '{\n  "a": 1\n}\n', '{"b":2}\n']);
    expect(stderrBuf).toEqual(["warn\n"]);

    expect(displayText("a\nb")).toBe("a b");
    expect(formatTable(["COL1", "COL2"], [["a", "b"], ["longer", 42]])).toBe(
      ["COL1    COL2", "------  ----", "a       b", "longer  42"].join("\n"),
    );
    // Display width handles emoji (🚨, ⚠️), combining marks (e + combining acute), and CJK wide chars accurately
    expect(displayWidth("abc")).toBe(3);
    expect(displayWidth("e\u0301")).toBe(1);
    expect(displayWidth("⚠️ Alert")).toBe(8);
    expect(displayWidth("🚨 P1")).toBe(5);
    expect(displayWidth("日本語")).toBe(6);
    const emojiTable = formatTable(["TITLE", "COL"], [["🚨 P1", "needs"], ["plain", "done"]]);
    const lines = emojiTable.split("\n");
    expect(lines[2]?.indexOf("needs")).toBe(lines[3]?.indexOf("done"));
    expect(formatTimestamp(1_700_000_000)).toBe("2023-11-14 22:13:20Z");
    expect(formatTimestamp(null)).toBe("-");
    expect(formatTimestamp("custom")).toBe("custom");
    expect(formatTimestamp("bad\x1b[31m\n2026")).toBe("bad [31m 2026");
    expect(formatTimestamp({ k: 1 })).toBe('{"k":1}');

    // emitJson and emitJsonLine escape DEL, C1 controls, Bidi overrides, and U+2028/U+2029 as valid lossless RFC 8259 \uXXXX
    const c1Out: string[] = [];
    const hostileText = "hi\u007f\u0080\u009b31m\u061c\u200e\u200f\u202a\u202egnp.exe\u2066\u2069a\u2028b\u2029c";
    withOutputSinks(
      { stdout: { write: (c) => c1Out.push(c) }, stderr: { write: () => undefined } },
      () => {
        emitJson({ text: hostileText });
        emitJsonLine({ text: hostileText });
      },
    );
    expect(c1Out[0]).toContain("\\u007f\\u0080\\u009b31m");
    expect(c1Out[0]).toContain("\\u202e");
    expect(c1Out[0]).toContain("\\u2028");
    expect(c1Out[0]).toContain("\\u2029");
    expect(c1Out[1]).toContain("\\u202e");
    expect(/[\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/.test(c1Out[0] ?? "")).toBe(false);
    expect(/[\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/.test(c1Out[1] ?? "")).toBe(false);
    expect(JSON.parse(c1Out[0] ?? "")).toEqual({ text: hostileText });
    expect(JSON.parse(c1Out[1] ?? "")).toEqual({ text: hostileText });
  });
});
