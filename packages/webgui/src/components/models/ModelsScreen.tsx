import { useState, type ReactNode } from "react";
import type { SessionSnapshot } from "../../lib/session-store";
import type { ActiveSectionProps, AgentsSectionProps, ProvidersSectionProps, RolesSectionProps } from "./contract";
import { ActiveSection } from "./ActiveSection";
import { RolesSection } from "./RolesSection";
import { AgentsSection } from "./AgentsSection";
import { ProvidersSection } from "./ProvidersSection";
import { ChevronDown, ChevronRight } from "lucide-react";
import "./models.css";

export interface ModelsScreenProps {
	snap?: SessionSnapshot;
	active: ActiveSectionProps;
	roles: RolesSectionProps;
	agents: AgentsSectionProps;
	providers: ProvidersSectionProps;
	collapsed?: Record<string, boolean>;
	onToggleSection?(section: string): void;
}

export function ModelsScreen({
	active,
	roles,
	agents,
	providers,
	collapsed: controlledCollapsed,
	onToggleSection,
}: ModelsScreenProps): ReactNode {
	const [internalCollapsed, setInternalCollapsed] = useState<Record<string, boolean>>({
		active: false,
		roles: false,
		agents: false,
		providers: false,
	});

	const collapsed = controlledCollapsed ?? internalCollapsed;
	const handleToggle = (section: string) => {
		if (onToggleSection) {
			onToggleSection(section);
		} else {
			setInternalCollapsed(prev => ({ ...prev, [section]: !prev[section] }));
		}
	};

	const sections: Array<{ key: string; title: string; body: ReactNode }> = [
		{ key: "active", title: "Active", body: <ActiveSection {...active} /> },
		{ key: "roles", title: "Roles", body: <RolesSection {...roles} /> },
		{ key: "agents", title: "Agents", body: <AgentsSection {...agents} /> },
		{ key: "providers", title: "Providers", body: <ProvidersSection {...providers} /> },
	];

	return (
		<div className="md-screen">
			{sections.map(section => (
				<section key={section.key} className="md-section-collapsible" data-section={section.key}>
					<button
						type="button"
						className="cc-lbl md-section-header"
						onClick={() => handleToggle(section.key)}
						aria-expanded={!collapsed[section.key]}
					>
						<span className="md-section-title">{section.title}</span>
						<span className="md-section-chevron">
							{collapsed[section.key] ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
						</span>
					</button>
					{!collapsed[section.key] && <div className="md-section-body">{section.body}</div>}
				</section>
			))}
		</div>
	);
}
