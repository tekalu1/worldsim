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
  /** メールアドレス。省くと <id>@<domain>。 */
  mail?: string;
  /** 居る部屋（rooms の id）。省くと 1 つ目の部屋。 */
  room?: string;
}

export interface OfficeDefinition {
  name: string;
  description?: string;
  people: OfficePerson[];
  /** 部屋の id → 名前。省くと「事務室」1 つ。声（say）は同じ部屋の人だけに届く。 */
  rooms?: Record<string, string>;
  /** メールアドレスの @ の後ろ。 */
  domain?: string;
  /** 職場にいれば知っていること（全員のアドレス・同じ部屋の人・共有フォルダーの場所）を、全員の初めの知識に入れる。 */
  introduce?: boolean;
  services?: WorldDefinition["infrastructure"]["services"];
}

/** 画面の無い職場。人のメールアドレスは、書かなければ <id>@example.test。 */
export function office(o: OfficeDefinition): WorldDefinition {
  const rooms = Object.entries(o.rooms ?? { office: "事務室" });
  const room = (p: OfficePerson) => p.room ?? rooms[0][0];
  const mail = (p: OfficePerson) => p.mail ?? `${p.id}@${o.domain ?? "example.test"}`;
  // 誰がどこにいるかは、人なら知っている。渡さないと、声の届かない相手に話しかける無駄な手ばかりになる
  const known = (p: OfficePerson) => {
    if (!o.introduce) return [];
    const here = o.people.filter((x) => room(x) === room(p) && x.id !== p.id).map((x) => x.name);
    return [
      `職場の人のメールアドレス: ${o.people.map((x) => `${x.name}（${x.role}）${mail(x)}`).join("、")}。共有フォルダーは /mnt/shared。`,
      `${here.length ? `同じ部屋にいるのは${here.join("・")}。` : "この部屋にほかの人はいない。"}ほかの人とはメールでやり取りする。`,
    ];
  };
  const actors: PersonDefinition[] = o.people.map(({ knowledge, constraints, behavior, room: _room, mail: _mail, ...p }) => ({
    ...p,
    constraints: constraints ?? [],
    initial_knowledge: [...known(p), ...(knowledge ?? [])],
    tool_proficiency: { browser: "mid", files: "mid", mail: "mid" },
    workstation: `pc_${p.id}`,
    ...(behavior ? { behavior } : {}),
  }));
  return {
    name: o.name,
    ...(o.description ? { description: o.description } : {}),
    infrastructure: {
      services: o.services ?? {},
      workstations: Object.fromEntries(o.people.map((p) => [`pc_${p.id}`, { location: room(p), mail: mail(p) }])),
    },
    actors,
    topology: { locations: rooms.map(([id, name]) => ({ id, name })) },
  };
}
