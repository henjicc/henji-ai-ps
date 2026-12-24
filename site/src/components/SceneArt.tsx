import type { CSSProperties } from "react";

/**
 * 官网示例画面：同一套合成几何，靠 CSS 变量切换天气与时间，不含真实照片。
 */
export type SceneMood = "dawn" | "night" | "snow" | "summer" | "lit";
export type ScenePart = "sky" | "far" | "lake" | "boat" | "near";

const BASE = {
  dawn:{s1:'#2A384B',s2:'#38475B',s3:'#4E5A6B',sun:'#EFA57C',m1:'#3B4B5F',m2:'#293648',cap:'#8795A4',lake:'#2E4054',lake2:'#73838F',hill:'#22322F',tree:'#101A1C',tree2:'#182728',wall:'#C6BAAB',roof:'#8A443A',win:'#2B2B32',boat:'#19171D',sail:'#DDD6CB',stars:0,snow:0},
  night:{s1:'#0E1B3D',s2:'#13254F',s3:'#1B3066',sun:'#F4F1DC',m1:'#263E74',m2:'#182A55',cap:'#3C5590',lake:'#112450',lake2:'#2C4A92',hill:'#0E1D33',tree:'#07121F',tree2:'#0B1A2B',wall:'#33456E',roof:'#141F3C',win:'#FFC84A',boat:'#0A1428',sail:'#8FA6DA',stars:1,snow:0},
  snow:{s1:'#C3D4DF',s2:'#D2DFE7',s3:'#E1EAEF',sun:'#F9FBFC',m1:'#A2B7C5',m2:'#7990A2',cap:'#FFFFFF',lake:'#ABC3D1',lake2:'#D9E6ED',hill:'#F2F6F8',tree:'#3F5B64',tree2:'#527079',wall:'#A5624A',roof:'#F8FBFC',win:'#FFD67A',boat:'#5B4038',sail:'#F7FAFB',stars:.75,snow:1},
  summer:{s1:'#4FB4E3',s2:'#69C1E9',s3:'#8FD2EE',sun:'#FFF6C2',m1:'#5FA3AC',m2:'#2F7D78',cap:'#D8F1EE',lake:'#2C9FC4',lake2:'#8ED6E4',hill:'#6BAF4B',tree:'#1F6B45',tree2:'#2C8152',wall:'#FFF6E3',roof:'#E2572B',win:'#3B6C86',boat:'#A83A23',sail:'#FFFFFF',stars:0,snow:0}
};

const PALETTES: Record<SceneMood, Record<string, string | number>> = {
  ...BASE,
  lit: { ...BASE.dawn, win: "#FFC84A", wall: "#E2CDAE" },
};

const tree = (x: number, y: number, h: number, c: string) =>`<path fill="var(--${c})" d="M${x},${y-h} l${h*.26},${h*.42} h-${h*.1} l${h*.2},${h*.44} h-${h*.72} l${h*.2},-${h*.44} h-${h*.1}z M${x-h*.04},${y-h*.16} h${h*.08} v${h*.18} h-${h*.08}z"/><path fill="#fff" opacity="var(--snow)" d="M${x},${y-h} l${h*.17},${h*.27} l-${h*.1},${-h*.05} l-${h*.07},${h*.08} l-${h*.08},${-h*.09} l-${h*.09},${h*.06}z"/>`;
const stars=[...Array(46)].map((_, i) =>`<circle cx="${(i*347)%1600}" cy="${(i*i*53)%390}" r="${1.4+(i%3)}"/>`).join('');
const PARTS: Record<ScenePart, string> = {
 sky:`<path fill="var(--s1)" d="M0 0h1600v620H0z"/><circle cx="1060" cy="300" r="300" fill="var(--s2)"/><circle cx="1060" cy="300" r="190" fill="var(--s3)"/><circle cx="1060" cy="300" r="96" fill="var(--sun)"/><g fill="#fff" opacity="var(--stars)">${stars}</g>`,
 far:`<path fill="var(--m1)" d="M0 610V420L160 260 300 400 400 300 640 540 760 420 900 560 1040 420 1180 560 1300 440 1420 560 1500 480 1600 580v30z"/><path fill="var(--cap)" d="M160 260l62 62-32 18-30-22-28 26-34-22zM400 300l54 54-30 16-24-20-26 24-28-20z"/><path fill="var(--m2)" d="M0 610v-90l120-120 160 160 80-80 130 130zM880 610l180-180 80 80 100-100 200 200z"/>`,
 lake:`<path fill="var(--lake)" d="M0 600h1600v300H0z"/><g fill="var(--lake2)"><path d="M1020 622h220v9h-220zM960 650h330v7H960zM1050 676h190v10h-190zM880 806h260v7H880zM1240 770h300v8h-300zM1080 850h330v9h-330zM760 640h120v6H760z"/></g>`,
 boat:`<g><path fill="var(--sail)" d="M1040 566v140h104zM1026 604v102h-72z"/><path fill="var(--boat)" d="M930 716h236l-36 38H966z"/><path fill="var(--lake2)" opacity=".7" d="M960 766h180v6H960z"/></g>`,
 near:`<path fill="var(--hill)" d="M0 900V600l210-52 330 80 250 110 110 162z"/><path fill="var(--hill)" d="M1600 900V800l-150 46-130 54z"/>
  <path fill="var(--roof)" d="M432 440h26v60h-26z"/><path fill="var(--wall)" d="M300 520h180v116H300z"/><path fill="var(--roof)" d="M276 524l114-112 114 112z"/><g fill="var(--win)"><path d="M322 550h40v38h-40zM418 550h40v38h-40z"/><circle cx="390" cy="482" r="15"/></g><path fill="var(--roof)" d="M374 572h32v64h-32z"/>
  ${tree(120,640,210,'tree')}${tree(214,612,150,'tree2')}${tree(40,690,250,'tree2')}${tree(560,688,150,'tree')}${tree(640,742,190,'tree2')}${tree(1530,872,200,'tree')}${tree(1448,884,130,'tree2')}`
};

const ORDER: readonly ScenePart[] = ["sky", "far", "lake", "boat", "near"];

function moodStyle(mood: SceneMood): CSSProperties {
  return Object.fromEntries(
    Object.entries(PALETTES[mood]).map(([key, value]) => [`--${key}`, String(value)]),
  ) as CSSProperties;
}

/** 几何只挂一份，其余位置用 <use> 引用。 */
export function SceneDefs() {
  return (
    <svg className="scene-defs" width="0" height="0" aria-hidden="true">
      <defs>
        {ORDER.map((part) => (
          <g key={part} id={`p-${part}`} dangerouslySetInnerHTML={{ __html: PARTS[part] }} />
        ))}
        <filter id="feather-soft" x="-20%" y="-20%" width="140%" height="140%">
          <feGaussianBlur stdDeviation="9" />
        </filter>
      </defs>
    </svg>
  );
}

export function Scene({ mood, parts = ORDER }: { mood: SceneMood; parts?: readonly ScenePart[] }) {
  return (
    <g style={moodStyle(mood)}>
      {parts.map((part) => (
        <use key={part} href={`#p-${part}`} />
      ))}
    </g>
  );
}

/** 收尾横幅把画面向左延长 700，给下载文字留出空地；形状与主画面在 x=0 处相接。 */
export function VistaExtension() {
  return (
    <g style={moodStyle("dawn")}>
      <path fill="var(--m1)" d="M-700 610V470L-560 340-400 480-250 330-90 490 0 420V610z" />
      <path fill="var(--cap)" d="M-250 330l56 56-30 18-26-20-28 24-26-22z" />
      <path fill="var(--m2)" d="M-700 610V560L-520 430-360 560-180 420 0 520V610z" />
      <path fill="var(--hill)" d="M-700 900V640L-430 662-160 630 0 600V900z" />
      <g dangerouslySetInnerHTML={{ __html: [tree(-610, 760, 180, "tree"), tree(-530, 700, 120, "tree2"), tree(-130, 720, 150, "tree"), tree(-60, 690, 200, "tree2")].join("") }} />
    </g>
  );
}
