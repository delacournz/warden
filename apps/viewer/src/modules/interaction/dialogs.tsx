import { Button } from "@delacournz/apogee/button";
import { Dialog, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@delacournz/apogee/dialog";
import { Input } from "@delacournz/apogee/input";
import { Switch } from "@delacournz/apogee/switch";
import { type FormEvent, useId, useState } from "react";

type DialogProps<T> = {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onSubmit: (value: T) => void;
};

/**
 * Text to type on the device, with a "clear first" switch. The dialog (base-ui) traps focus,
 * restores it on close and closes on Escape; the field is focused on open and Enter submits.
 */
export function TextDialog({ open, onOpenChange, onSubmit }: DialogProps<{ text: string; clearFirst: boolean }>) {
	const [text, setText] = useState("");
	const [clearFirst, setClearFirst] = useState(false);
	const fieldId = useId();
	const switchId = useId();

	const submit = (event: FormEvent) => {
		event.preventDefault();
		if (text === "") return;
		onSubmit({ text, clearFirst });
		setText("");
		onOpenChange(false);
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogPopup className="max-w-sm">
				<form onSubmit={submit} className="contents">
					<DialogHeader>
						<DialogTitle>Enter text</DialogTitle>
					</DialogHeader>
					<DialogPanel className="flex flex-col gap-3">
						<label htmlFor={fieldId} className="sr-only">
							Text to type on the device
						</label>
						<Input
							id={fieldId}
							placeholder="Text to type"
							value={text}
							onChange={(e) => setText(e.target.value)}
							autoComplete="off"
							autoCorrect="off"
							spellCheck={false}
							autoFocus
						/>
						<div className="flex items-center gap-2 text-xs">
							<Switch id={switchId} checked={clearFirst} onCheckedChange={setClearFirst} />
							<label htmlFor={switchId}>Clear the field first</label>
						</div>
					</DialogPanel>
					<DialogFooter>
						<Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
							Cancel
						</Button>
						<Button type="submit" disabled={text === ""}>
							Type
						</Button>
					</DialogFooter>
				</form>
			</DialogPopup>
		</Dialog>
	);
}
