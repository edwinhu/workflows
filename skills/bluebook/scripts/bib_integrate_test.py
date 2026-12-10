"""precompute_cached_displays: the cached NOTEREF text follows the numbering mode."""
import sys
from pathlib import Path

from lxml import etree

sys.path.insert(0, str(Path(__file__).resolve().parent))
import bib_integrate as bi  # noqa: E402

W = bi.W
NS = f'xmlns:w="{W}"'


def _docs(first_id):
    """Body refs with xml ids first_id, first_id+1; bookmark on the second; a NOTEREF to it in the first."""
    a, c = first_id, first_id + 1
    doc = etree.fromstring(
        f'<w:document {NS}><w:body><w:p>'
        f'<w:r><w:footnoteReference w:id="{a}"/></w:r>'
        f'<w:bookmarkStart w:id="1" w:name="_RefBib_x"/>'
        f'<w:r><w:footnoteReference w:id="{c}"/></w:r><w:bookmarkEnd w:id="1"/>'
        f'</w:p></w:body></w:document>')
    fns = etree.fromstring(
        f'<w:footnotes {NS}><w:footnote w:id="{a}"><w:p>'
        f'<w:r><w:fldChar w:fldCharType="begin"/></w:r>'
        f'<w:r><w:instrText> NOTEREF _RefBib_x \\h </w:instrText></w:r>'
        f'<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>99</w:t></w:r>'
        f'<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p></w:footnote>'
        f'<w:footnote w:id="{c}"><w:p><w:r><w:t>src</w:t></w:r></w:p></w:footnote></w:footnotes>')
    return doc, fns


def _text(fns):
    return next(t.text for t in fns.iter(f"{{{W}}}t") if t.text == t.text and t.text.isdigit())


def test_display_by_order_ignores_xml_id_offset():
    doc, fns = _docs(9)  # ids start at 9, as in a pandoc letter
    bi.precompute_cached_displays(doc, fns, display_by_order=True)
    assert _text(fns) == "2"


def test_default_still_subtracts_bio_count():
    doc, fns = _docs(9)
    bi.precompute_cached_displays(doc, fns, bio_count=3)
    assert _text(fns) == "7"  # 10 - 3: the law-review assumption, unchanged
