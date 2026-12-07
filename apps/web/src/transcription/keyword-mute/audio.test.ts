import { expect, test } from "bun:test";
import { muteSampleSpans } from "./audio";

test("streamed preview agrees with export across a trimmed, double-speed clip", () => {
	const ranges: [number, number][] = [
		[0, 1],
		[2.25, 3],
		[3.5, 5],
	];
	const whole = muteSampleSpans(ranges, 2, 2, 16, 16);
	expect(whole).toEqual([
		[2, 8],
		[12, 16],
	]);
	const left = muteSampleSpans(ranges, 2, 2, 16, 7);
	const right = muteSampleSpans(ranges, 2 + 7 / 8, 2, 16, 9);
	const samples = (spans: [number, number][], offset = 0) =>
		spans.flatMap(([start, end]) =>
			Array.from({ length: end - start }, (_, i) => offset + start + i),
		);
	expect([...samples(left), ...samples(right, 7)]).toEqual(samples(whole));
});

test("older projects and empty selections retain all samples", () => {
	expect(muteSampleSpans(undefined, 0, 1, 48000, 96000)).toEqual([]);
	expect(muteSampleSpans([], 0, 1, 48000, 96000)).toEqual([]);
});
