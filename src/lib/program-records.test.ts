import { describe, expect, it } from "vitest";
import {
  decodeEnumList,
  decodeProgramList,
  decodeTextList,
  decodeHistoryMinutes,
  decodeHistoryUids,
  decodeProgramDetails,
  decodeSessionSummary,
} from "./program-records";

// Real values of a washer-dryer and a dishwasher (2026-09-27), checked against
// their run history: the last run was the spin program (31670), 12 minutes,
// 14:35:55 → 14:47:59 UTC — the summary says the same.
const WD_SUMMARY =
  '{"counter":359,"end":"2026-09-27T14:47:59.859Z","sequence":[{"configuration":{"options":[{"uid":24585,"value":false}],"program":31670},"details":[{"uid":616,"value":339},{"uid":623,"value":0},{"uid":626,"value":0},{"uid":628,"value":40},{"uid":8198,"value":0},{"uid":4356,"value":true}]}],"start":"2026-09-27T14:35:55.271Z"}';
const DW_SUMMARY =
  '{"counter":517,"end":"2026-09-27T21:28:11+00:00","sequence":[{"configuration":{"options":[],"program":8195},"details":[]}],"start":"2026-09-27T19:31:03+00:00"}';

describe("program records", () => {
  it("reads the program history newest first", () => {
    expect(decodeHistoryUids("ewN7B3u2e7Y")).toEqual([31670, 31670, 31495, 31491]);
    expect(decodeHistoryMinutes("AL0A-QAMAAw")).toEqual([12, 12, 249, 189]);
  });

  it("reads a program's lifetime counters", () => {
    expect(decodeProgramDetails("D3sHAF0AXwANqOA")).toEqual({
      uid: 31495,
      completed: 93,
      started: 95,
      seconds: 895200,
    });
    expect(decodeProgramDetails("D3u5AAEAAQAAFGQ")).toEqual({ uid: 31673, completed: 1, started: 1, seconds: 5220 });
  });

  it("reads the summary of the last run", () => {
    expect(decodeSessionSummary(WD_SUMMARY)).toEqual({
      counter: 359,
      start: Date.parse("2026-09-27T14:35:55.271Z"),
      end: Date.parse("2026-09-27T14:47:59.859Z"),
      programUid: 31670,
      // Numbers only — a flag (4356) is no figure of the run.
      details: { 616: 339, 623: 0, 626: 0, 628: 40, 8198: 0 },
    });
    expect(decodeSessionSummary(DW_SUMMARY)?.programUid).toBe(8195);
  });

  it("reads the summary the event stream hands over already parsed", () => {
    // Verbatim from krobi's server log (2026-10-10 09:53:59, washer-dryer): the
    // stream sent the record as an object, and the adapter reported it unreadable.
    const streamed: unknown = JSON.parse(
      '{"counter":374,"end":"2026-10-10T07:53:53.882Z","sequence":[{"configuration":{"options":[{"uid":27143,"value":false},{"uid":24833,"value":true},{"uid":24834,"value":true},{"uid":24584,"value":false},{"uid":24578,"value":254},{"uid":24581,"value":8},{"uid":24577,"value":254},{"uid":27395,"value":0},{"uid":531,"value":4680},{"uid":551,"value":4680},{"uid":12289,"value":1}],"program":31491},"details":[{"uid":616,"value":354},{"uid":627,"value":140320},{"uid":617,"value":2096520},{"uid":622,"value":12340000},{"uid":628,"value":462},{"uid":630,"value":6300},{"uid":623,"value":84000},{"uid":626,"value":0},{"uid":8197,"value":7372},{"uid":8198,"value":59},{"uid":8199,"value":5609},{"uid":8200,"value":35}]}],"start":"2026-10-10T06:08:20.480Z"}',
    );
    expect(decodeSessionSummary(streamed)).toEqual({
      counter: 374,
      start: Date.parse("2026-10-10T06:08:20.480Z"),
      end: Date.parse("2026-10-10T07:53:53.882Z"),
      programUid: 31491,
      details: {
        616: 354,
        617: 2096520,
        622: 12340000,
        623: 84000,
        626: 0,
        627: 140320,
        628: 462,
        630: 6300,
        8197: 7372,
        8198: 59,
        8199: 5609,
        8200: 35,
      },
    });
    // The same holds for the other JSON records the stream may send parsed.
    expect(decodeTextList(["E15"])).toBe("E15");
    expect(decodeTextList({ length: 0, list: [] })).toBe("");
    expect(decodeProgramList({ length: 1, list: [{ program: 8200 }] })).toEqual([8200]);
  });

  it("reads the fault codes as one text, empty when there is none", () => {
    expect(decodeTextList("[]")).toBe("");
    expect(decodeTextList('["E15", "E24"]')).toBe("E15, E24");
    expect(decodeTextList("[4711]")).toBe("4711");
    // The appliances' local form of the same list.
    expect(decodeTextList('{"length":0,"list":[]}')).toBe("");
    expect(decodeTextList('{"length":1,"list":["E15"]}')).toBe("E15");
  });

  it("reads the program a favourite slot holds", () => {
    // Local form (hcpy2-0/hcpy#116, zibous allMandatoryValues.json:117).
    expect(decodeProgramList('{"length":1,"list":[{"program":8200,"options":[{"uid":5136,"value":false}]}]}')).toEqual([
      8200,
    ]);
    expect(decodeProgramList("null")).toBeUndefined();
    expect(decodeProgramList('{"list":[{"program":"x"}]}')).toBeUndefined();
  });

  it("reads the program key a favourite slot holds in the cloud's program-record form", () => {
    // A dishwasher's favourite over the cloud (2026-12-15): a list of program records with key, options and name.
    const record = [
      {
        key: "Dishcare.Dishwasher.Program.PreRinse",
        options: [
          { key: "Dishcare.Dishwasher.Option.SilenceOnDemand", value: false, name: "Jetzt Leise" },
          { key: "BSH.Common.Option.StartInRelative", value: 0, unit: "seconds", name: "Startzeit" },
        ],
        name: "Vorspülen",
      },
    ];
    expect(decodeProgramList(record)).toEqual(["Dishcare.Dishwasher.Program.PreRinse"]);
    expect(decodeProgramList(JSON.stringify(record))).toEqual(["Dishcare.Dishwasher.Program.PreRinse"]);
    expect(decodeProgramList([{ key: "Dishcare.Dishwasher.Option.SilenceOnDemand" }])).toBeUndefined();
    expect(decodeProgramList([{ key: 42 }])).toBeUndefined();
  });

  it("decodes a value of another shape to nothing — never to a guess, never raw", () => {
    // Wrong marker, wrong length, not base64, odd byte count.
    expect(decodeProgramDetails("AEQAGABFAAA")).toBeUndefined();
    // Right length, wrong first byte.
    expect(decodeProgramDetails("DnsHAF0AXwANqOA")).toBeUndefined();
    expect(decodeProgramDetails("D3sHAF0AXwANqO")).toBeUndefined();
    expect(decodeProgramDetails("not base64!")).toBeUndefined();
    expect(decodeHistoryUids("AAAA")).toBeUndefined();
    expect(decodeHistoryUids("")).toBeUndefined();
    expect(decodeHistoryUids(42)).toBeUndefined();
    // The summary: not JSON, no counter, no program number, unreadable times.
    expect(decodeSessionSummary("ewN7e3sDewc")).toBeUndefined();
    expect(decodeSessionSummary('{"start":"2026-09-27T14:35:55Z"}')).toBeUndefined();
    expect(decodeSessionSummary(WD_SUMMARY.replace('"program":31670', '"program":"x"'))).toBeUndefined();
    expect(decodeSessionSummary(WD_SUMMARY.replace("2026-09-27T14:47:59.859Z", "later"))).toBeUndefined();
    // Fault codes: not a list, or a list of records.
    expect(decodeTextList('{"code":1}')).toBeUndefined();
    expect(decodeTextList('[{"code":1}]')).toBeUndefined();
    expect(decodeTextList("E15")).toBeUndefined();
    expect(decodeTextList("[broken")).toBeUndefined();
  });

  it("reads every program of a list, and no list where one entry is no program", () => {
    expect(decodeProgramList([{ program: 8200 }, { key: "Dishcare.Dishwasher.Program.Eco50" }])).toEqual([
      8200,
      "Dishcare.Dishwasher.Program.Eco50",
    ]);
    expect(decodeProgramList([{ program: 8200 }, { x: 1 }])).toBeUndefined();
    expect(decodeProgramList([])).toBeUndefined();
    expect(decodeProgramList(["Dishcare.Dishwasher.Program.Eco50"])).toBeUndefined();
    expect(decodeProgramList([{ program: 8200.5 }])).toBeUndefined();
  });
});

describe("a list the appliance keeps as one value", () => {
  const monday = "BSH.Common.EnumType.Weekdays.Monday";

  it.each([
    [[monday]],
    [JSON.stringify([monday])],
    [{ length: 1, list: [monday] }],
    [`{"length":1,"list":["${monday}"]}`],
  ])("reads %j", value => {
    expect(decodeEnumList(value)).toEqual([monday]);
  });

  it("reads an empty list, and nothing else", () => {
    expect(decodeEnumList([])).toEqual([]);
    expect(decodeEnumList(["Dishcare.Dishwasher.Program.Eco50"])).toEqual(["Dishcare.Dishwasher.Program.Eco50"]);
    for (const other of [monday, "[broken", "", 5, null, undefined, ["text"], [monday, 5], { x: 1 }]) {
      expect(decodeEnumList(other)).toBeUndefined();
    }
  });
});
