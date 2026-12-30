"""Build the two pages from their sources, each a self-contained, ASCII-only HTML file in the
repository root:

  npno2montage.html  the converter  (page_template.html + npno_core.js + templates/*.bin)
  editor.html        the editor     (editor_template.html + npno_core.js + npno_edit.js + editor_app.js)

    python3 web/build_page.py"""
import base64
import pathlib
import re

here = pathlib.Path(__file__).parent
root = here.parent
src = lambda n: (here / n).read_text()
js = lambda n: re.sub(r'[^\x00-\x7f]', lambda m: '\\u%04x' % ord(m.group()), src(n))   # \u escapes: encoding-proof
b64 = lambda n: base64.b64encode((root / 'templates' / n).read_bytes()).decode()


def notice(name, lgpl_parts):
    return (f'<!-- {name}: part of Nord Piano Sample Converter, https://github.com/vanzea/Nord-Piano-Sample-Converter\n'
            '     Copyright (c) 2026 Jeroen van Zutphen. MIT licence (LICENSE in the repository), except\n'
            f'     {lgpl_parts},\n'
            '     from ConvertWithMoss by Juergen Mossgraber, under the LGPL-3.0 (LICENSES/ in the repository). -->\n')


def standalone(body, note):
    return ('<!doctype html>\n' + note + '<html lang="en">\n<head>\n<meta charset="utf-8">\n'
            '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n'
            '<style>:root{color-scheme:light dark}body{margin:0}img{max-width:100%}</style>\n'
            '</head>\n<body>\n' + body + '\n</body>\n</html>\n')


def build(name, template, parts, lgpl_parts):
    page = src(template)
    for key, text in parts:
        assert '</script' not in text, f'{key} contains </script'
        assert page.count('{{' + key + '}}') == 1, f'{template}: {{{{{key}}}}} must occur once'
        page = page.replace('{{' + key + '}}', text)
    bad = [(i, c) for i, c in enumerate(page) if ord(c) > 127]
    assert not bad, f'{name}: non-ASCII characters {bad[:5]}'
    out = standalone(page, notice(name, lgpl_parts))
    assert out.isascii()
    (root / name).write_text(out)
    print(f'{name}: {len(out)} bytes, ASCII only')


core = js('npno_core.js')
build('npno2montage.html', 'page_template.html',
      [('CORE', core), ('TPL1', b64('InitPerf405.bin')), ('TPL8', b64('InitPerf405-8.bin')), ('EDITOR_HREF', 'editor.html')],
      'the YSFC section of the embedded npno_core.js and the embedded MONTAGE templates')
build('editor.html', 'editor_template.html',
      [('CORE', core), ('EDIT', js('npno_edit.js')), ('APP', js('editor_app.js')), ('CONVERTER_HREF', 'npno2montage.html')],
      'the YSFC section of the embedded npno_core.js')
