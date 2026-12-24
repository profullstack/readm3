/**
 * A workbook's charts, drawn as SVG from the cells they point at. One value axis per
 * chart; a tooltip on hover and on keyboard focus; a legend from two series up. The
 * numbers themselves are in the grid above. Every label is a cell's text, so it only
 * ever goes in as text.
 */
import { formatNumber, type Chart, type ChartSeries } from "../src/xlsx.ts";

const NS = "http://www.w3.org/2000/svg";
/** Drawn at about the width it is shown, so its text stays the size of the page's. */
const WIDTH = 460;
/** Colours follow the series in a fixed order; a ninth would have none of its own. */
const MAX_SERIES = 8;
const MAX_BARS = 60;
const MAX_POINTS = 2_000;

function svg<K extends keyof SVGElementTagNameMap>(name: K, attributes: Record<string, string | number>, text?: string): SVGElementTagNameMap[K] {
  const node = document.createElementNS(NS, name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
  if (text !== undefined) node.textContent = text;
  return node;
}
const color = (i: number) => `var(--chart-${i + 1})`;
const clip = (text: string, length: number) => text.length > length ? `${text.slice(0, length - 1)}…` : text;

/** Round steps covering the values, and zero where bars start from it. */
export function ticks(low: number, high: number, zero: boolean): number[] {
  let min = zero ? Math.min(0, low) : low;
  let max = zero ? Math.max(0, high) : high;
  if (min === max) { min -= zero ? 0 : 1; max += 1; }
  const rough = (max - min) / 5;
  const power = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((n) => n * power).find((n) => n >= rough)!;
  const from = Math.floor(min / step + 1e-9);
  return Array.from({ length: Math.ceil(max / step - 1e-9) - from + 1 }, (_, i) => Number(((from + i) * step).toPrecision(12)));
}

function axisText(value: number, all: number[], format: string | undefined): string {
  if (format?.includes("%")) return formatNumber(value, all.some((n) => Math.abs(n * 100 % 1) > 1e-6) ? "0.0%" : "0%");
  const sign = /[$€£¥]/.exec(format ?? "")?.[0] ?? "";
  const compact = all.some((n) => Math.abs(n) >= 10_000);
  const text = Math.abs(value).toLocaleString("en-US", compact ? { notation: "compact", maximumFractionDigits: 2 } : { maximumFractionDigits: 6 });
  return `${value < 0 ? "-" : ""}${sign}${text}`;
}

/** A bar from the baseline with its far end rounded. */
function barPath(x: number, y: number, length: number, thick: number, across: boolean): string {
  const r = Math.min(4, Math.abs(length), thick / 2);
  const s = Math.sign(length) || 1;
  return across
    ? `M${x},${y}h${length - s * r}q${s * r},0 ${s * r},${r}v${thick - 2 * r}q0,${r} ${-s * r},${r}h${-(length - s * r)}z`
    : `M${x},${y}v${-(length - s * r)}q0,${-s * r} ${r},${-s * r}h${thick - 2 * r}q${r},0 ${r},${s * r}v${length - s * r}z`;
}

interface Tip { title: string; rows: { index: number; name: string; value: string }[] }

export function renderChart(chart: Chart): HTMLElement {
  const figure = document.createElement("figure");
  figure.className = "sheet-chart";
  const caption = document.createElement("figcaption");
  caption.textContent = chart.title || chart.series.map((series) => series.name).filter(Boolean).slice(0, 3).join(", ") || "Chart";
  figure.append(caption);
  const notes: string[] = [];
  const series = chart.series.slice(0, chart.kind === "pie" ? 1 : MAX_SERIES);
  if (series.length < chart.series.length) notes.push(`${chart.series.length - series.length} more series in the file`);
  const values = series.flatMap((one) => one.values).filter((value) => value !== null);
  if (!values.length) {
    const empty = document.createElement("p");
    empty.className = "media-note";
    empty.textContent = "This chart has no numbers to draw.";
    figure.append(empty);
    return figure;
  }
  const show = (one: ChartSeries, value: number | null) => value === null ? "(empty)" : formatNumber(value, one.format ?? "General");
  const tip = document.createElement("div");
  tip.className = "chart-tip";
  tip.hidden = true;
  const tell = (what: Tip, x: number, y: number) => {
    const title = document.createElement("small");
    title.textContent = what.title;
    tip.replaceChildren(title, ...what.rows.map((row) => {
      const line = document.createElement("div");
      const key = document.createElement("i");
      key.style.background = color(row.index);
      const value = document.createElement("strong");
      value.textContent = row.value;
      line.append(key, value, ` ${row.name}`);
      return line;
    }));
    tip.hidden = false;
    // Placed in the figure's own box, and kept inside it.
    const box = plot.getBoundingClientRect();
    const scale = box.width / WIDTH;
    tip.style.top = `${plot.offsetTopInFigure() + y * scale + 12}px`;
    tip.style.left = `${Math.max(0, Math.min(box.width - tip.offsetWidth, x * scale + 12))}px`;
  };
  const hide = () => { tip.hidden = true; };
  /** A mark that says its value on hover and on focus. */
  const mark = (node: SVGElement, what: Tip, x: number, y: number) => {
    node.setAttribute("tabindex", "0");
    node.setAttribute("role", "img");
    node.setAttribute("aria-label", `${what.title}: ${what.rows.map((row) => `${row.name ? `${row.name} ` : ""}${row.value}`).join(", ")}`);
    node.classList.add("chart-mark");
    node.addEventListener("pointerenter", () => tell(what, x, y));
    node.addEventListener("focus", () => tell(what, x, y));
    node.addEventListener("pointerleave", hide);
    node.addEventListener("blur", hide);
    return node;
  };

  const height = { value: 300 };
  const root = svg("svg", { role: "group", "aria-label": `${caption.textContent}, ${chart.kind} chart` });
  const plot = Object.assign(root, { offsetTopInFigure: () => root.getBoundingClientRect().top - figure.getBoundingClientRect().top });
  const nameOf = (i: number) => series[i]!.name || `Series ${i + 1}`;
  const count = Math.max(...series.map((one) => Math.max(one.values.length, one.categories.length)));
  const categories = Array.from({ length: count }, (_, i) => series.find((one) => one.categories[i])?.categories[i] ?? String(i + 1));

  if (chart.kind === "pie") drawPie(); else if (chart.kind === "bar") drawBars(); else drawUpright();
  root.setAttribute("viewBox", `0 0 ${WIDTH} ${height.value}`);

  const legend = chart.kind === "pie" || series.length > 1 ? document.createElement("ul") : null;
  if (legend) {
    legend.className = "chart-legend";
    const names = chart.kind === "pie" ? pieSlices().map((slice) => `${slice.name} · ${(slice.share * 100).toFixed(1)}%`) : series.map((_, i) => nameOf(i));
    names.forEach((name, i) => {
      const item = document.createElement("li");
      const key = document.createElement("i");
      key.style.background = color(i);
      item.append(key, name);
      legend.append(item);
    });
    figure.append(legend);
  }
  figure.append(root, tip);
  if (notes.length) {
    const note = document.createElement("p");
    note.className = "media-note";
    note.textContent = `${notes.join(" · ")}.`;
    figure.append(note);
  }
  return figure;

  function pieSlices() {
    const one = series[0]!;
    const all = one.values.map((value, i) => ({ name: categories[i]!, value: Math.max(0, value ?? 0) })).filter((slice) => slice.value > 0);
    const total = all.reduce((sum, slice) => sum + slice.value, 0) || 1;
    // Past the colours there are, the smallest slices are one.
    const sorted = all.length > MAX_SERIES ? [...all].sort((a, b) => b.value - a.value) : all;
    const kept = all.length > MAX_SERIES ? sorted.slice(0, MAX_SERIES - 1) : sorted;
    const rest = sorted.slice(kept.length).reduce((sum, slice) => sum + slice.value, 0);
    return [...kept, ...rest ? [{ name: `Other (${sorted.length - kept.length})`, value: rest }] : []].map((slice) => ({ ...slice, share: slice.value / total }));
  }
  function drawPie() {
    height.value = 260;
    if (series[0]!.values.some((value) => (value ?? 0) < 0)) notes.push("Negative values have no slice");
    const [cx, cy, r] = [WIDTH / 2, 130, 115];
    let from = -Math.PI / 2;
    pieSlices().forEach((slice, i) => {
      const to = from + slice.share * Math.PI * 2;
      const at = (angle: number, radius = r) => `${cx + radius * Math.cos(angle)},${cy + radius * Math.sin(angle)}`;
      const node = slice.share > 0.9999 ? svg("circle", { cx, cy, r }) : svg("path", { d: `M${cx},${cy}L${at(from)}A${r},${r} 0 ${slice.share > 0.5 ? 1 : 0} 1 ${at(to)}Z` });
      node.setAttribute("fill", color(i));
      node.setAttribute("stroke", "var(--surface)");
      node.setAttribute("stroke-width", "2");
      const middle = (from + to) / 2;
      root.append(mark(node, { title: slice.name, rows: [{ index: i, name: `${(slice.share * 100).toFixed(1)}%`, value: show(series[0]!, slice.value) }] }, cx + r / 2 * Math.cos(middle), cy + r / 2 * Math.sin(middle)));
      from = to;
    });
  }

  /** The highest and lowest the plot reaches: stacked bars add up. */
  function reach(shown: number): number[] {
    if (!chart.stacked) return values;
    return Array.from({ length: shown }, (_, i) => [1, -1].map((sign) => series.reduce((sum, one) => sum + ((one.values[i] ?? 0) * sign > 0 ? one.values[i]! : 0), 0))).flat();
  }
  function drawBars() {
    const shown = Math.min(count, MAX_BARS);
    if (shown < count) notes.push(`The first ${shown} of ${count.toLocaleString()} rows are drawn`);
    const lanes = chart.stacked ? 1 : series.length;
    const thick = Math.max(6, Math.min(18, 44 / lanes));
    const band = lanes * (thick + 2) + 10;
    const left = Math.min(170, Math.max(...categories.slice(0, shown).map((name) => Math.min(24, name.length))) * 6.6 + 14);
    const all = reach(shown);
    const scale = ticks(Math.min(...all), Math.max(...all), true);
    const [min, max] = [scale[0]!, scale.at(-1)!];
    const x = (value: number) => left + (value - min) / (max - min) * (WIDTH - left - 64);
    height.value = shown * band + 34;
    for (const tick of scale) root.append(svg("line", { x1: x(tick), x2: x(tick), y1: 4, y2: height.value - 26, class: tick === 0 ? "chart-base" : "chart-grid" }), svg("text", { x: x(tick), y: height.value - 10, "text-anchor": "middle" }, axisText(tick, scale, series[0]!.format)));
    for (let i = 0; i < shown; i++) {
      const top = 8 + i * band;
      const label = svg("text", { x: left - 8, y: top + band / 2 - 2, "text-anchor": "end" }, clip(categories[i]!, 24));
      label.append(svg("title", {}, categories[i]!));
      root.append(label);
      const ends = [0, 0];
      series.forEach((one, s) => {
        const value = one.values[i] ?? null;
        if (value === null) return;
        const side = value < 0 ? 1 : 0;
        const start = chart.stacked ? ends[side]! : 0;
        ends[side] = start + value;
        const y = top + (chart.stacked ? 0 : s * (thick + 2));
        const length = x(start + value) - x(start);
        root.append(mark(svg("path", { d: barPath(x(start) + (chart.stacked && start ? 1 : 0), y, chart.stacked && start ? length - 1 : length, thick, true), fill: color(s) }), { title: categories[i]!, rows: [{ index: s, name: series.length > 1 ? nameOf(s) : "", value: show(one, value) }] }, x(Math.max(0, start + value)), y));
        if (series.length === 1) root.append(svg("text", { x: x(value) + (value < 0 ? -5 : 5), y: y + thick / 2 + 4, "text-anchor": value < 0 ? "end" : "start", class: "chart-value" }, show(one, value)));
      });
    }
  }

  function drawUpright() {
    const columns = chart.kind === "column";
    const scatter = chart.kind === "scatter";
    const shown = Math.min(count, columns ? MAX_BARS : MAX_POINTS);
    if (shown < count) notes.push(`The first ${shown.toLocaleString()} of ${count.toLocaleString()} points are drawn`);
    const all = columns ? reach(shown) : values;
    const scale = ticks(Math.min(...all), Math.max(...all), columns || chart.kind === "area");
    const [min, max] = [scale[0]!, scale.at(-1)!];
    const labels = scale.map((tick) => axisText(tick, scale, series[0]!.format));
    const left = Math.max(...labels.map((label) => label.length)) * 6.8 + 14;
    const [top, bottom, right] = [12, 260, WIDTH - 12];
    const y = (value: number) => bottom - (value - min) / (max - min) * (bottom - top);
    scale.forEach((tick, i) => root.append(svg("line", { x1: left, x2: right, y1: y(tick), y2: y(tick), class: tick === Math.max(0, min) ? "chart-base" : "chart-grid" }), svg("text", { x: left - 8, y: y(tick) + 4, "text-anchor": "end" }, labels[i])));
    const band = (right - left) / shown;
    if (scatter) {
      const points = series.flatMap((one, s) => one.values.slice(0, shown).map((value, i) => ({ s, one, value, across: Number(one.categories[i] ?? i + 1) }))).filter((point) => point.value !== null && Number.isFinite(point.across));
      if (!points.length) return;
      const xs = ticks(Math.min(...points.map((point) => point.across)), Math.max(...points.map((point) => point.across)), false);
      const x = (value: number) => left + (value - xs[0]!) / (xs.at(-1)! - xs[0]!) * (right - left);
      for (const tick of xs) root.append(svg("text", { x: x(tick), y: bottom + 20, "text-anchor": "middle" }, axisText(tick, xs, undefined)));
      for (const { s, one, value, across } of points) {
        const group = svg("g", {});
        // The dot is small; what you point at is not.
        group.append(svg("circle", { cx: x(across), cy: y(value!), r: 12, fill: "transparent" }), svg("circle", { cx: x(across), cy: y(value!), r: 4.5, fill: color(s), stroke: "var(--surface)", "stroke-width": 2 }));
        root.append(mark(group, { title: formatNumber(across, "General"), rows: [{ index: s, name: nameOf(s), value: show(one, value) }] }, x(across), y(value!)));
      }
      return;
    }
    const every = Math.max(1, Math.ceil(shown / Math.max(1, Math.floor((right - left) / (Math.min(14, Math.max(...categories.slice(0, shown).map((name) => name.length))) * 6.6 + 14)))));
    const x = (i: number) => left + (i + 0.5) * band;
    for (let i = 0; i < shown; i += every) {
      const label = svg("text", { x: x(i), y: bottom + 20, "text-anchor": "middle" }, clip(categories[i]!, 14));
      label.append(svg("title", {}, categories[i]!));
      root.append(label);
    }
    if (columns) {
      const lanes = chart.stacked ? 1 : series.length;
      const thick = Math.max(2, Math.min(24, (band * 0.75) / lanes - 2));
      for (let i = 0; i < shown; i++) {
        const ends = [0, 0];
        series.forEach((one, s) => {
          const value = one.values[i] ?? null;
          if (value === null) return;
          const side = value < 0 ? 1 : 0;
          const start = chart.stacked ? ends[side]! : 0;
          ends[side] = start + value;
          const at = x(i) - lanes * (thick + 2) / 2 + (chart.stacked ? 0 : s * (thick + 2)) + 1;
          const length = y(start) - y(start + value) - (chart.stacked && start ? 1 : 0);
          root.append(mark(svg("path", { d: barPath(at, y(start) - (chart.stacked && start ? 1 : 0), length, thick, false), fill: color(s) }), { title: categories[i]!, rows: [{ index: s, name: series.length > 1 ? nameOf(s) : "", value: show(one, value) }] }, at, y(start + value)));
          if (series.length === 1 && shown <= 8) root.append(svg("text", { x: x(i), y: y(value) + (value < 0 ? 15 : -6), "text-anchor": "middle", class: "chart-value" }, show(one, value)));
        });
      }
      return;
    }
    series.forEach((one, s) => {
      // A gap in the data is a gap in the line.
      const runs: number[][] = [[]];
      one.values.slice(0, shown).forEach((value, i) => { if (value === null) runs.push([]); else runs.at(-1)!.push(i); });
      for (const run of runs) {
        if (!run.length) continue;
        const line = run.map((i) => `${x(i)},${y(one.values[i]!)}`).join("L");
        if (chart.kind === "area") root.append(svg("path", { d: `M${x(run[0]!)},${y(Math.max(0, min))}L${line}L${x(run.at(-1)!)},${y(Math.max(0, min))}Z`, fill: color(s), "fill-opacity": 0.1 }));
        if (run.length === 1) root.append(svg("circle", { cx: x(run[0]!), cy: y(one.values[run[0]!]!), r: 4, fill: color(s) }));
        else root.append(svg("path", { d: `M${line}`, fill: "none", stroke: color(s), "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" }));
      }
    });
    // A hairline finds the nearest position and reads out every series there; the arrows move it.
    const hair = svg("line", { y1: top, y2: bottom, class: "chart-hair", visibility: "hidden" });
    const field = svg("rect", { x: left, y: top, width: right - left, height: bottom - top, fill: "transparent", tabindex: 0, role: "img", "aria-label": "Values: use the left and right arrows" });
    let current = 0;
    const read = (i: number) => {
      current = Math.max(0, Math.min(shown - 1, i));
      hair.setAttribute("x1", String(x(current)));
      hair.setAttribute("x2", String(x(current)));
      hair.setAttribute("visibility", "visible");
      const what = { title: categories[current]!, rows: series.map((one, s) => ({ index: s, name: series.length > 1 ? nameOf(s) : "", value: show(one, one.values[current] ?? null) })) };
      field.setAttribute("aria-label", `${what.title}: ${what.rows.map((row) => `${row.name} ${row.value}`).join(", ")}`);
      tell(what, x(current), top + 20);
    };
    const leave = () => { hair.setAttribute("visibility", "hidden"); hide(); };
    field.addEventListener("pointermove", (event) => { const box = root.getBoundingClientRect(); read(Math.floor(((event.clientX - box.left) / box.width * WIDTH - left) / band)); });
    field.addEventListener("pointerleave", leave);
    field.addEventListener("focus", () => read(current));
    field.addEventListener("blur", leave);
    field.addEventListener("keydown", (event) => { if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.preventDefault(); read(current + (event.key === "ArrowLeft" ? -1 : 1)); } });
    root.append(hair, field);
  }
}
