# 설명서 PDF 만들기

```bash
pip install markdown          # 한 번만
D=실습녹화기_최종본/1_설명서
python3 scripts/manual-pdf/md2html.py "$D/실습녹화기_사용설명서.md" /tmp/manual.html
node scripts/manual-pdf/pdf.cjs /tmp/manual.html "$D/실습녹화기_사용설명서.pdf"
```

한글 글꼴(Pretendard 또는 Noto Sans CJK KR)이 설치되어 있어야 합니다. Playwright(Chromium)를 씁니다.
