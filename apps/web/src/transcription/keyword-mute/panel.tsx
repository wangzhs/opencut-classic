"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useEditor } from "@/editor/use-editor";
import type { MediaAsset } from "@/media/types";
import { getSourceTimeAtClipTime } from "@/retime/resolve";
import type { VideoElement } from "@/timeline";
import { TICKS_PER_SECOND } from "@/wasm";
import { silenceBuffer } from "./audio";
import { recognizeAsset, readAudioWindow, withAudioTrack } from "./recognize";
import init, {
	findKeywordHits,
	mergeMuteRanges,
} from "./generated/keyword_mute";

interface Hit {
	keyword: string;
	context: string;
	start: number;
	end: number;
	precise: boolean;
	selected: boolean;
}

export function KeywordMutePanel({
	element,
	asset,
	trackId,
}: {
	element: VideoElement;
	asset: MediaAsset;
	trackId: string;
}) {
	const editor = useEditor();
	const [terms, setTerms] = useState("最低价");
	const [hits, setHits] = useState<Hit[]>([]);
	const [status, setStatus] = useState("");
	const [busy, setBusy] = useState(false);
	const job = useRef<AbortController | null>(null);
	const audition = useRef<AbortController | null>(null);
	const start = element.trimStart / TICKS_PER_SECOND;
	const end =
		start +
		getSourceTimeAtClipTime({
			clipTime: element.duration / TICKS_PER_SECOND,
			retime: element.retime,
		});
	useEffect(() => {
		try {
			setTerms(localStorage.getItem("opencut-mute-keywords") ?? "最低价");
		} catch {}
		return () => {
			job.current?.abort();
			audition.current?.abort();
		};
	}, []);

	async function search() {
		const keywords = [
			...new Set(
				terms
					.split(/[\n,，]+/)
					.map((s) => s.trim())
					.filter(Boolean),
			),
		];
		if (!keywords.length || job.current) return;
		const controller = new AbortController();
		job.current = controller;
		setHits([]);
		setBusy(true);
		setStatus("读取识别记录…");
		try {
			try {
				localStorage.setItem("opencut-mute-keywords", terms);
			} catch {}
			await init();
			controller.signal.throwIfAborted();
			const chunks = await recognizeAsset(asset, controller.signal, setStatus);
			controller.signal.throwIfAborted();
			const results: Hit[] = JSON.parse(
				findKeywordHits(JSON.stringify(chunks), JSON.stringify(keywords)),
			);
			const visible = results
				.filter((hit) => hit.end > start && hit.start < end)
				.map((hit) => ({
					...hit,
					start: Math.max(start, hit.start),
					end: Math.min(end, hit.end),
					selected: hit.precise,
				}));
			setHits(visible);
			setStatus(
				`找到 ${visible.length} 处，${visible.filter((h) => !h.precise).length} 处需确认`,
			);
		} catch (error) {
			if (!controller.signal.aborted) setStatus(String(error));
		} finally {
			if (!controller.signal.aborted) {
				setBusy(false);
				job.current = null;
			}
		}
	}

	function patch(index: number, update: Partial<Hit>) {
		setHits((previous) =>
			previous.map((hit, i) => (i === index ? { ...hit, ...update } : hit)),
		);
	}

	async function listen(hit: Hit, muted: boolean) {
		audition.current?.abort();
		const controller = new AbortController();
		audition.current = controller;
		editor.playback.pause();
		const context = new AudioContext();
		const close = () => {
			if (context.state !== "closed") void context.close();
		};
		controller.signal.addEventListener("abort", close, { once: true });
		try {
			await context.resume();
			const from = Math.max(start, hit.start - 1.5);
			const buffer = await withAudioTrack(asset, (sink, duration) =>
				readAudioWindow(
					sink,
					from,
					Math.min(duration, end, hit.end + 1.5),
					controller.signal,
				),
			);
			controller.signal.throwIfAborted();
			if (muted) silenceBuffer(buffer, [[hit.start, hit.end]], from);
			const node = context.createBufferSource();
			node.buffer = buffer;
			node.connect(context.destination);
			node.onended = close;
			node.start();
		} catch (error) {
			if (!controller.signal.aborted) setStatus(String(error));
			close();
		}
	}

	const valid = (h: Hit) => h.start >= start && h.end <= end && h.end > h.start;
	const selected = hits.filter((h) => h.selected);
	function apply() {
		const ranges = JSON.parse(
			mergeMuteRanges(
				JSON.stringify([
					...(element.keywordMuteRanges ?? []),
					...selected.map((h) => [h.start, h.end]),
				]),
			),
		) as [number, number][];
		editor.timeline.updateElements({
			updates: [
				{
					elementId: element.id,
					trackId,
					patch: { keywordMuteRanges: ranges },
				},
			],
		});
		setStatus(`已应用 ${selected.length} 处静音，可撤销`);
	}

	return (
		<section className="flex flex-col gap-3 p-3 text-sm">
			<label className="flex flex-col gap-1 font-medium">
				按关键词静音
				<input
					className="rounded border bg-background px-2 py-1"
					value={terms}
					disabled={busy}
					onChange={(e) => {
						setTerms(e.target.value);
						setHits([]);
						setStatus("");
					}}
					placeholder="多个词用逗号隔开"
				/>
			</label>
			<p className="text-xs text-muted-foreground">
				首次查找会下载普通话识别所用的 Whisper Small 模型。
			</p>
			<div className="flex gap-2">
				<Button size="sm" disabled={busy || !terms.trim()} onClick={search}>
					查找命中
				</Button>
				{busy && (
					<Button
						size="sm"
						variant="outline"
						onClick={() => {
							job.current?.abort();
							job.current = null;
							setBusy(false);
							setStatus("已暂停，下次查找会继续");
						}}
					>
						暂停
					</Button>
				)}
			</div>
			<p role="status">{status}</p>
			{hits.map((hit, index) => (
				<div key={index} className="flex flex-col gap-2 border-t pt-2">
					<label>
						<input
							type="checkbox"
							checked={hit.selected}
							onChange={(e) => patch(index, { selected: e.target.checked })}
						/>{" "}
						{hit.context}
					</label>
					{!hit.precise && (
						<span className="text-xs">待确认 · 请试听并校准范围</span>
					)}
					<div className="flex flex-wrap gap-2">
						{(["start", "end"] as const).map((field) => (
							<label key={field}>
								{field === "start" ? "起" : "止"}（秒）
								<input
									type="number"
									className="w-24 rounded border bg-background px-1"
									step="0.01"
									min={start}
									max={end}
									value={Number.isFinite(hit[field]) ? hit[field] : ""}
									onChange={(e) =>
										patch(index, { [field]: e.target.valueAsNumber })
									}
								/>
							</label>
						))}
					</div>
					<div className="flex gap-2">
						{[false, true].map((muted) => (
							<Button
								key={String(muted)}
								size="sm"
								variant="outline"
								disabled={!valid(hit)}
								onClick={() => listen(hit, muted)}
							>
								{muted ? "听静音" : "听原声"}
							</Button>
						))}
					</div>
				</div>
			))}
			{hits.length > 0 && (
				<Button
					disabled={!selected.length || !selected.every(valid)}
					onClick={apply}
				>
					应用 {selected.length} 处静音
				</Button>
			)}
		</section>
	);
}
