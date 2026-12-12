"""설명서 Markdown → 인쇄용 HTML. 사용: python3 md2html.py <설명서.md> <출력.html>
- 이미지 경로는 설명서 폴더 기준 file:// 로 바꾼다.
- '---'(가로줄)은 다음 쪽으로 넘기는 표시로 쓴다.
"""
import os, re, sys
import markdown

src, out = sys.argv[1], sys.argv[2]
base = os.path.dirname(os.path.abspath(src))
md = open(src, encoding='utf-8').read()


def normalize_indent(text):
    # 설명서는 목록 안쪽을 2~3칸으로 들여 썼다. Python-Markdown은 4칸 단위로 읽으므로 맞춰 준다(코드 블록은 그대로).
    out, fence = [], False
    for line in text.split('\n'):
        if line.lstrip().startswith('```'):
            fence = not fence
        k = len(line) - len(line.lstrip(' '))
        if not fence and 0 < k and line.strip():
            line = ' ' * (-(-k // 3) * 4) + line.lstrip(' ')
        out.append(line)
    return '\n'.join(out)


md = normalize_indent(md)


def slugify(value, sep):
    return re.sub(r'[^\w\- ]', '', value.strip().lower()).replace(' ', '-')


html = markdown.markdown(md, extensions=['tables', 'fenced_code', 'toc', 'sane_lists'],
                         extension_configs={'toc': {'slugify': slugify}})
html = re.sub(r'src="(?!https?:|data:|file:)([^"]+)"', lambda m: f'src="file://{os.path.join(base, m.group(1))}"', html)
html = html.replace('<hr />', '<div class="page-break"></div>')

# 목차의 링크가 실제 제목 id와 맞는지 확인(깨진 링크 찾기)
ids = set(re.findall(r'id="([^"]+)"', html))
broken = [h for h in re.findall(r'href="#([^"]+)"', html) if h not in ids]
print('broken anchors:', broken)

CSS = """
@page { size: A4; margin: 16mm 14mm 18mm; }
* { box-sizing: border-box; }
body { font-family: Pretendard, 'Noto Sans CJK KR', 'Noto Sans KR', sans-serif; color: #1f2937; font-size: 10.5pt; line-height: 1.65; margin: 0; }
h1 { font-size: 24pt; color: #2563eb; border-bottom: 3px solid #2563eb; padding-bottom: 6px; margin: 0 0 14px; }
h2 { font-size: 15pt; color: #111827; border-left: 6px solid #2563eb; padding-left: 10px; margin: 0 0 12px; }
h3 { font-size: 12pt; color: #1e3a8a; margin: 18px 0 6px; }
p, li { orphans: 3; widows: 3; }
a { color: #2563eb; text-decoration: none; }
code { font-family: 'Noto Sans Mono CJK KR', monospace; font-size: 9pt; background: #f3f4f6; border: 1px solid #e5e7eb; border-radius: 4px; padding: 0 4px; }
pre { background: #f3f4f6; border-radius: 6px; padding: 8px 10px; white-space: pre-wrap; }
img { max-width: 100%; max-height: 105mm; display: block; margin: 8px auto 12px; border: 1px solid #e5e7eb; border-radius: 6px; box-shadow: 0 2px 6px rgba(0,0,0,.08); break-inside: avoid; }
table { border-collapse: collapse; width: 100%; margin: 8px 0 12px; font-size: 9.5pt; break-inside: avoid; }
th, td { border: 1px solid #d1d5db; padding: 5px 8px; vertical-align: top; text-align: left; }
th { background: #eff6ff; }
blockquote { margin: 12px 0; padding: 8px 14px; background: #fffbeb; border-left: 4px solid #f59e0b; border-radius: 4px; color: #78350f; break-inside: avoid; }
blockquote p { margin: 4px 0; }
.page-break { break-after: page; height: 0; }
ul, ol { padding-left: 22px; }
"""
open(out, 'w', encoding='utf-8').write(
    f'<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>실습 녹화기 사용 설명서</title><style>{CSS}</style></head><body>{html}</body></html>')
