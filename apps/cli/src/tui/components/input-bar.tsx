import {
	decodePasteBytes,
	type KeyEvent,
	type PasteEvent,
	stripAnsiSequences,
	type TextareaRenderable,
} from "@opentui/core";
import { useDialogState } from "@opentui-ui/dialog/react";
import { useCallback, useEffect, useRef } from "react";
import {
	readClipboardImageDataUrl,
	readImagePasteAttachment,
	readImmediateImagePasteAttachment,
} from "../utils/image-paste";
import { shouldCompactPastedText } from "../utils/pasted-snippets";

export type TextareaHandle = Pick<
	TextareaRenderable,
	| "plainText"
	| "onSubmit"
	| "focus"
	| "setText"
	| "insertText"
	| "cursorOffset"
	| "visualCursor"
	| "height"
	| "virtualLineCount"
	| "extmarks"
	| "getSelection"
>;

export interface InputBarProps {
	accent: string;
	ruleColor: string;
	inputForeground: string;
	inputPlaceholder: string;
	placeholder: string;
	initialValue: string;
	inputKey: number;
	onSubmit: () => void;
	onContentChange: (text: string) => void;
	onImagePaste?: (dataUrl: string) => string;
	onLargeTextPaste?: (text: string) => string;
	onVisualCursorChange?: (cursor: {
		visualCol: number;
		visualRow: number;
	}) => void;
	onFocusRequest?: () => void;
	textareaRef?: React.MutableRefObject<TextareaHandle | null>;
}

function readTextPaste(event: PasteEvent): string | null {
	if (
		event.metadata?.kind === "binary" ||
		event.metadata?.mimeType?.startsWith("image/")
	) {
		return null;
	}

	return stripAnsiSequences(decodePasteBytes(event.bytes));
}

export function InputBar(props: InputBarProps) {
	const {
		accent,
		ruleColor,
		inputForeground,
		inputPlaceholder,
		placeholder,
		initialValue,
		inputKey,
		onSubmit,
		onContentChange,
	} = props;
	const localRef = useRef<TextareaHandle | null>(null);
	const inputRef = props.textareaRef ?? localRef;

	// While any dialog is open the textarea must release keyboard focus:
	// with `focused` forced on, every re-render (spinner, status line,
	// streaming) re-grabs focus and the textarea silently swallows
	// printable/arrow keys before they reach the open dialog's
	// useDialogKeyboard handlers. The dialog library restores focus here
	// when the last dialog closes.
	const isDialogOpen = useDialogState((s) => s.isOpen);

	// After the last dialog closes, actively (re-)focus the textarea. The
	// dialog manager only restores its savedFocus target — which can be a
	// stale or destroyed renderable when the textarea remounted while the
	// dialog was open (`key={inputKey}` bumps on submit) — and the
	// `focused={!isDialogOpen}` prop flip alone does not take keyboard
	// focus. Observed as: keystrokes silently dropped after closing a
	// dialog (e.g. /agents) until restart — the M3.3 acceptance suite
	// reproduced it deterministically. The small delay runs AFTER the
	// dialog manager's own 1ms restore so this focus wins.
	const wasDialogOpenRef = useRef(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: inputRef is a stable ref; only the dialog transition should re-run this
	useEffect(() => {
		if (isDialogOpen) {
			wasDialogOpenRef.current = true;
			return;
		}
		if (!wasDialogOpenRef.current) return;
		wasDialogOpenRef.current = false;
		const timer = setTimeout(() => inputRef.current?.focus(), 50);
		return () => clearTimeout(timer);
	}, [isDialogOpen]);

	const onSubmitRef = useRef(onSubmit);
	onSubmitRef.current = onSubmit;
	const onContentChangeRef = useRef(onContentChange);
	onContentChangeRef.current = onContentChange;
	const onImagePasteRef = useRef(props.onImagePaste);
	onImagePasteRef.current = props.onImagePaste;
	const onLargeTextPasteRef = useRef(props.onLargeTextPaste);
	onLargeTextPasteRef.current = props.onLargeTextPaste;
	const onVisualCursorChangeRef = useRef(props.onVisualCursorChange);
	onVisualCursorChangeRef.current = props.onVisualCursorChange;

	const emitVisualCursorChange = useCallback(() => {
		const cursor = inputRef.current?.visualCursor;
		if (!cursor) return;
		onVisualCursorChangeRef.current?.({
			visualCol: cursor.visualCol,
			visualRow: cursor.visualRow,
		});
	}, [inputRef]);

	const textareaRefCallback = useCallback(
		(node: unknown) => {
			const ta = node as TextareaHandle | null;
			inputRef.current = ta;
			if (ta) {
				ta.onSubmit = () => {
					onSubmitRef.current();
				};
				emitVisualCursorChange();
			}
		},
		[emitVisualCursorChange, inputRef],
	);

	const insertImageAttachment = useCallback(
		(dataUrl: string) => {
			const marker = onImagePasteRef.current?.(dataUrl);
			if (!marker) return;
			inputRef.current?.insertText(`${marker} `);
			queueMicrotask(() => {
				const text = inputRef.current?.plainText ?? "";
				onContentChangeRef.current(text);
			});
		},
		[inputRef],
	);

	const insertAtomicText = useCallback(
		(text: string) => {
			const ta = inputRef.current;
			if (!ta) return;

			const selection = ta.getSelection();
			const start = selection
				? Math.min(selection.start, selection.end)
				: ta.cursorOffset;
			ta.insertText(text);
			ta.extmarks.create({
				start,
				end: start + text.length,
				virtual: true,
			});
			queueMicrotask(() => {
				const plainText = inputRef.current?.plainText ?? "";
				onContentChangeRef.current(plainText);
			});
		},
		[inputRef],
	);

	const handlePaste = useCallback(
		(event: PasteEvent) => {
			if (onImagePasteRef.current) {
				const immediate = readImmediateImagePasteAttachment(event);
				if (immediate) {
					event.preventDefault();
					insertImageAttachment(immediate.dataUrl);
					return;
				}
			}

			const pastedText = readTextPaste(event);
			if (
				pastedText &&
				shouldCompactPastedText(pastedText) &&
				onLargeTextPasteRef.current
			) {
				const marker = onLargeTextPasteRef.current(pastedText);
				event.preventDefault();
				insertAtomicText(marker);
				return;
			}

			if (onImagePasteRef.current) {
				void readImagePasteAttachment(event).then((attachment) => {
					if (!attachment) return;
					event.preventDefault();
					insertImageAttachment(attachment.dataUrl);
				});
			}
		},
		[insertAtomicText, insertImageAttachment],
	);

	const handleKeyDown = useCallback(
		(event: KeyEvent) => {
			if (!event.ctrl || event.name !== "v" || !onImagePasteRef.current) {
				return;
			}

			void readClipboardImageDataUrl().then((dataUrl) => {
				if (!dataUrl) return;
				event.preventDefault();
				insertImageAttachment(dataUrl);
			});
		},
		[insertImageAttachment],
	);

	return (
		<box
			flexDirection="row"
			alignItems="flex-start"
			border={["top", "bottom"]}
			borderStyle="single"
			borderColor={ruleColor}
			onMouseDown={props.onFocusRequest}
		>
			<text fg={accent}>
				<strong>{"❯"}</strong>
			</text>
			<box flexGrow={1} paddingLeft={1}>
				<textarea
					key={inputKey}
					ref={textareaRefCallback as React.RefCallback<never>}
					initialValue={initialValue}
					onContentChange={() => {
						queueMicrotask(() => {
							const text = inputRef.current?.plainText ?? "";
							onContentChangeRef.current(text);
							emitVisualCursorChange();
						});
					}}
					onPaste={handlePaste}
					onKeyDown={(event: KeyEvent) => {
						handleKeyDown(event);
						queueMicrotask(() => {
							emitVisualCursorChange();
						});
					}}
					placeholder={placeholder}
					placeholderColor={inputPlaceholder}
					textColor={inputForeground}
					focusedTextColor={inputForeground}
					focused={!isDialogOpen}
					flexGrow={1}
					cursorColor={accent}
					minHeight={1}
					maxHeight={5}
					wrapMode="word"
					keyBindings={[
						{ name: "return", action: "submit" },
						{ name: "return", shift: true, action: "newline" },
						{ name: "return", ctrl: true, action: "newline" },
						{ name: "return", meta: true, action: "newline" },
					]}
				/>
			</box>
		</box>
	);
}
