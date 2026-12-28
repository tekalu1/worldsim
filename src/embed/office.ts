// 1 つの部屋に何人かがいる、いちばん小さい世界を短く書く。
import type { PersonDefinition, WorldDefinition } from "./types.ts";

export interface OfficePerson {
  id: string;
  name: string;
  role: string;
  goal: string;
  knowledge?: string[];
  constraints?: string[];
  app_check_minutes?: number;
  behavior?: "active" | "reactive";
}

/** 人のメールアドレスは <id>@example.test。同じ部屋にいるので、声（say）は全員に届く。 */
export function office(o: { name: string; description?: string; people: OfficePerson[] }): WorldDefinition {
  const actors: PersonDefinition[] = o.people.map(({ knowledge, constraints, behavior, ...p }) => ({
    ...p,
    constraints: constraints ?? [],
    initial_knowledge: knowledge ?? [],
    tool_proficiency: { browser: "mid", files: "mid", mail: "mid" },
    workstation: `pc_${p.id}`,
    ...(behavior ? { behavior } : {}),
  }));
  return {
    name: o.name,
    ...(o.description ? { description: o.description } : {}),
    infrastructure: {
      services: {},
      workstations: Object.fromEntries(o.people.map((p) => [`pc_${p.id}`, { location: "office", mail: `${p.id}@example.test` }])),
    },
    actors,
    topology: { locations: [{ id: "office", name: "事務室" }] },
  };
}
