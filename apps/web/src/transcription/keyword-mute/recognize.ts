import { ALL_FORMATS, AudioBufferSink, BlobSource, Input } from "mediabunny";
import type { MediaAsset } from "@/media/types";
import { IndexedDBAdapter } from "@/services/storage/indexeddb-adapter";
import { TranscriptionService } from "@/services/transcription/service";
import type { TranscriptionSegment } from "../types";

interface Chunk {
	offset: number;
	start: number;
	end: number;
	words: boolean;
	segments: TranscriptionSegment[];
}

const cache = new IndexedDBAdapter<Chunk>({
	dbName: "opencut-keyword-transcripts",
	storeName: "chunks",
});
const chunkSeconds = 120;
const contextSeconds = 5;
const sampleRate = 16_000;

export async function readAudioWindow(
	sink: AudioBufferSink,
	start: number,
	end: number,
	signal: AbortSignal,
) {
	const offline = new OfflineAudioContext(
		1,
		Math.max(1, Math.ceil((end - start) * sampleRate)),
		sampleRate,
	);
	for await (const { buffer, timestamp } of sink.buffers(start, end)) {
		signal.throwIfAborted();
		const offset = Math.max(0, start - timestamp);
		const duration = Math.min(
			buffer.duration - offset,
			end - Math.max(start, timestamp),
		);
		if (duration <= 0) continue;
		const node = offline.createBufferSource();
		node.buffer = buffer;
		node.connect(offline.destination);
		node.start(Math.max(0, timestamp - start), offset, duration);
	}
	signal.throwIfAborted();
	return offline.startRendering();
}

export async function withAudioTrack<T>(
	asset: MediaAsset,
	run: (sink: AudioBufferSink, duration: number) => Promise<T>,
) {
	const input = new Input({
		source: new BlobSource(asset.file),
		formats: ALL_FORMATS,
	});
	try {
		const track = await input.getPrimaryAudioTrack();
		if (!track) throw new Error("素材没有音轨");
		const duration = await track.computeDuration();
		if (!Number.isFinite(duration) || duration <= 0)
			throw new Error("无法读取音轨时长");
		return await run(new AudioBufferSink(track), duration);
	} finally {
		input.dispose();
	}
}

export async function recognizeAsset(
	asset: MediaAsset,
	signal: AbortSignal,
	progress: (message: string) => void,
) {
	const service = new TranscriptionService();
	const stop = () => service.terminate();
	signal.addEventListener("abort", stop, { once: true });
	try {
		return await withAudioTrack(asset, async (sink, duration) => {
			const chunks: Chunk[] = [];
			for (let start = 0; start < duration; start += chunkSeconds) {
				signal.throwIfAborted();
				const end = Math.min(duration, start + chunkSeconds);
				const key = JSON.stringify([
					"small-zh-word-v1",
					asset.id,
					asset.file.size,
					start,
				]);
				progress(
					`识别第 ${chunks.length + 1} / ${Math.ceil(duration / chunkSeconds)} 段`,
				);
				let chunk = await cache.get(key);
				if (!chunk) {
					const offset = Math.max(0, start - contextSeconds);
					const buffer = await readAudioWindow(
						sink,
						offset,
						Math.min(duration, end + contextSeconds),
						signal,
					);
					signal.throwIfAborted();
					const result = await service.transcribe({
						audioData: buffer.getChannelData(0),
						language: "zh",
						modelId: "whisper-small",
						wordTimestamps: true,
						onProgress: (p) => {
							if (p.status === "loading-model")
								progress(`加载语音模型 ${p.progress}%`);
						},
					});
					signal.throwIfAborted();
					chunk = {
						start,
						end,
						offset,
						segments: result.segments,
						words: result.words === true,
					};
					await cache.set({ key, value: chunk });
				}
				chunks.push(chunk);
			}
			return chunks;
		});
	} finally {
		signal.removeEventListener("abort", stop);
		service.terminate();
	}
}
