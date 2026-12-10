import type { ReactNode } from "react";
import { memo, useState } from "react";
import { ChevronRight } from "lucide-react";

export const DeveloperRow = memo(function DeveloperRow({
	content,
	timestamp,
	label,
}: {
	content: string;
	timestamp: string;
	label?: string;
}): ReactNode {
	const [open, setOpen] = useState(false);
	const preview = content.length > 120 ? content.slice(0, 120) + "..." : content;
	return (
		<div className="tr-row tr-row--developer" title={timestamp}>
			<button type="button" className="tr-developer-toggle" aria-expanded={open} onClick={() => setOpen(v => !v)}>
				<ChevronRight size={14} className={`tr-chev${open ? " tr-chev--open" : ""}`} />
				<span className="tr-developer-label">{label ?? "system"}</span>
				{!open && label === undefined && <span className="tr-developer-preview">{preview}</span>}
			</button>
			{open && <pre className="tr-developer-body">{content}</pre>}
		</div>
	);
});
