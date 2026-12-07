// Convert source-media seconds to half-open sample spans in this output buffer.
// Both the preview and export use the same rounding at each boundary.
export function muteSampleSpans(
	ranges: readonly [number, number][] | undefined,
	sourceStart: number,
	sourceSecondsPerSecond: number,
	sampleRate: number,
	length: number,
): [number, number][] {
	const spans: [number, number][] = [];
	const scale = sampleRate / sourceSecondsPerSecond;
	for (const [start, end] of ranges ?? []) {
		if (end <= sourceStart) continue;
		const from = Math.max(0, Math.ceil((start - sourceStart) * scale));
		if (from >= length) break;
		const to = Math.min(length, Math.ceil((end - sourceStart) * scale));
		if (from < to) spans.push([from, to]);
	}
	return spans;
}

export function silenceBuffer(
	buffer: AudioBuffer,
	ranges: [number, number][] | undefined,
	sourceStart: number,
	rate = 1,
) {
	if (!ranges?.length) return;
	const spans = muteSampleSpans(
		ranges,
		sourceStart,
		rate,
		buffer.sampleRate,
		buffer.length,
	);
	for (const [start, end] of spans) {
		for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
			buffer.getChannelData(channel).fill(0, start, end);
		}
	}
}
