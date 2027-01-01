# Builds dist/vendor/fonts/gantry-*.woff2 from D-DIN (Datto, OFL 1.1): fixed-width figures added as tnum, cut to Latin, renamed
# because "D-DIN" is a reserved font name. Needs fontTools and brotli. python scripts/build-gantry.py D_DIN_DIR OUT_DIR
import sys
from copy import deepcopy
from fontTools.ttLib import TTFont
from fontTools.feaLib.builder import addOpenTypeFeaturesFromString
from fontTools import subset
src,out=sys.argv[1:3]
WIDE={'Regular':504,'Bold':528}
for style,file in (('Regular','D-DIN.ttf'),('Bold','D-DIN-Bold.ttf')):
    f=TTFont(f'{src}/{file}');cmap=f.getBestCmap();glyf=f['glyf'];hmtx=f['hmtx'];k=f['head'].unitsPerEm/1000;order=list(f.getGlyphOrder());rules=[]
    for char in '0123456789':
        name=cmap[ord(char)];new=name+'.tnum';g=deepcopy(glyf[name]);old,lsb=hmtx[name];shift=round((WIDE[style]*k-old)/2)
        g.coordinates.translate((shift,0));g.recalcBounds(glyf);order.append(new);f.setGlyphOrder(order);glyf.glyphs[new]=g;hmtx.metrics[new]=(round(WIDE[style]*k),g.xMin);rules.append(f'sub {name} by {new};')
    f['maxp'].numGlyphs=len(order)
    addOpenTypeFeaturesFromString(f,'languagesystem DFLT dflt; languagesystem latn dflt; feature tnum {'+' '.join(rules)+'} tnum;',tables=['GSUB'])
    for rec in f['name'].names:
        if rec.nameID in (1,3,4,6,16): rec.string={1:'Gantry',3:f'Gantry {style} 1.0',4:f'Gantry {style}',6:f'Gantry-{style}',16:'Gantry'}[rec.nameID]
    o=subset.Options();o.layout_features=['tnum','kern','liga'];o.flavor='woff2';o.name_IDs=[0,1,2,3,4,6,13,14];o.hinting=False
    s=subset.Subsetter(o);s.populate(unicodes=[*range(0x20,0x7f),0xa0,0xb0,0xb7,0xd7,0x2013,0x2014,0x2018,0x2019,0x201c,0x201d,0x2026,0x2212]);s.subset(f);f.flavor='woff2'
    f.save(f'{out}/gantry-{style.lower()}.woff2');print(style,f['head'].unitsPerEm,len(f.getGlyphOrder()))
