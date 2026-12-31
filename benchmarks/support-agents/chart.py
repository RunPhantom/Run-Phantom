#!/usr/bin/env python3
"""Draws screenshots/comparison-light.svg and comparison-dark.svg from the numbers of score.py."""
from pathlib import Path
from score import results

OUT = Path(__file__).resolve().parents[2] / "screenshots"
NAMES = {"run-phantom": "Run Phantom", "agentevals": "AgentEvals", "langfuse": "Langfuse", "langwatch-scenario": "LangWatch Scenario", "mlflow": "MLflow", "opik": "Opik", "promptfoo": "promptfoo"}
PANELS = {"out-of-the-box": ("Out of the box", "What each tool ships for agent runs. Nobody typed in a rule."),
          "same-question": ("The same question", "Each tool asks the model one shared question in its own way.")}
THEMES = {"light": {"page": "#FFFFFF", "ink": "#14171F", "soft": "#5A6274", "grid": "#E4E7EE", "bar": "#B6BCC9", "own": "#0021CC"},
          "dark": {"page": "#0D1117", "ink": "#E8EBF2", "soft": "#A3AAB8", "grid": "#262C38", "bar": "#566075", "own": "#7C93FF"}}
LEFT, RIGHT, ROW, BAR = 170, 690, 30, 16


def draw(data, c):
    x = lambda share: round(LEFT + (RIGHT - LEFT) * share, 1)
    text = lambda px, py, s, size=14, fill="ink", weight=400, anchor="start": f'<text x="{px}" y="{py}" font-size="{size}" font-weight="{weight}" fill="{c[fill]}" text-anchor="{anchor}">{s}</text>'
    out, y = [text(20, 36, "Did the tool judge the run right?", 21, weight=650),
              text(20, 60, "Average of faulty runs caught and good runs passed, in percent. 200 recorded agent runs.", fill="soft"),
              text(20, 80, "The thin line on each bar is the 95% interval.", fill="soft")], 118
    for key, (title, note) in PANELS.items():
        rows = data[key]["rows"]
        tools = sorted((k for k in rows if not k.startswith("baseline/")), key=lambda k: (-rows[k]["score"], k))
        top, plain = y + 38, rows["baseline/plain-judge"]["score"]
        end = top + ROW * len(tools)
        out += [text(20, y, title, 16, weight=650), text(20, y + 20, note, 13, "soft")]
        for share in (0, 0.25, 0.5, 0.75, 1):
            out += [f'<line x1="{x(share)}" x2="{x(share)}" y1="{top}" y2="{end}" stroke="{c["grid"]}"/>', text(x(share), end + 18, round(100 * share), 12, "soft", anchor="middle")]
        for i, k in enumerate(tools):
            r, own, by = rows[k], k.endswith("/run-phantom"), top + ROW * i + (ROW - BAR) / 2
            (lo, hi), w, mid = r["interval"], x(r["score"]) - LEFT, by + BAR / 2
            out += [text(LEFT - 12, mid + 5, NAMES[k.split("/")[1]], weight=650 if own else 400, anchor="end"),
                    f'<path d="M{LEFT} {by}h{w - 4:.1f}a4 4 0 0 1 4 4v{BAR - 8}a4 4 0 0 1 -4 4h-{w - 4:.1f}z" fill="{c["own" if own else "bar"]}"/>',
                    f'<line x1="{x(lo)}" x2="{x(hi)}" y1="{mid}" y2="{mid}" stroke="{c["page"]}" stroke-width="5"/>',
                    f'<line x1="{x(lo)}" x2="{x(hi)}" y1="{mid}" y2="{mid}" stroke="{c["ink"]}" stroke-width="1.5"/>',
                    text(740, mid + 5, f'{100 * r["score"]:.1f}', weight=650 if own else 400, anchor="end")]
        out += [f'<line x1="{x(plain)}" x2="{x(plain)}" y1="{top - 6}" y2="{end}" stroke="{c["ink"]}" stroke-width="1.5" stroke-dasharray="4 4"/>',
                text(x(plain), top - 12, f"no tool, one plain model call: {100 * plain:.1f}", 12, "soft", anchor="middle")]
        y = end + 62
    out += [text(20, y - 14, "Made and run by the makers of Run Phantom. Every tool used the same model, gpt-6-luna, as its judge.", 13, "soft"),
            text(20, y + 5, "A tool that calls every run faulty would score 50.", 13, "soft")]
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 760 {y + 22}" width="760" height="{y + 22}" font-family="-apple-system, BlinkMacSystemFont, \'Segoe UI\', Helvetica, Arial, sans-serif">\n'
            f'<rect width="760" height="{y + 22}" rx="8" fill="{c["page"]}"/>\n' + "\n".join(out) + "\n</svg>\n")


if __name__ == "__main__":
    data = results()
    for theme, colours in THEMES.items():
        (OUT / f"comparison-{theme}.svg").write_text(draw(data, colours), encoding="utf-8")
