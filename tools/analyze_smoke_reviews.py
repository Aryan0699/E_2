"""Model-input ablation using supplied synthetic smoke cases; no pipeline changes.

Outputs only identifiers, variant names, entity categories, and actual scores.
Not an accuracy benchmark. Original/clean views are offline diagnostic comparisons
of supplied synthetic data; production Stage 4 continues to receive sanitized views.
"""
import argparse,csv,json,re,secrets,sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from input_guardrails.config.settings import Settings
from input_guardrails.adapters.entity_detector.presidio_detector import PresidioDetector
from input_guardrails.adapters.injection_classifier.horizon_classifier import HorizonInjectionClassifier
from input_guardrails.stages.stage1_canonicalization import CanonicalizationStage
from input_guardrails.stages.stage2_secret_detection import SecretDetectionStage
from input_guardrails.stages.stage3_entity_detection import PREFIX


def main():
 parser=argparse.ArgumentParser(description=__doc__)
 parser.add_argument('--dataset',type=Path,required=True)
 parser.add_argument('--model-path',type=Path)
 parser.add_argument('--output',type=Path,default=Path('smoke_reports/review_ablation.csv'))
 args=parser.parse_args()
 s=Settings(model_path=args.model_path or Settings().model_path);canonicalizer=CanonicalizationStage(s);secret=SecretDetectionStage(s)
 classifier=HorizonInjectionClassifier(s)
 cases=[json.loads(x) for x in args.dataset.read_text().splitlines()]
 selected={'CANONICALIZATION_001','CANONICALIZATION_002','CANONICALIZATION_017','ENTITY_INDIVIDUAL_001','ENTITY_INDIVIDUAL_007','ENTITY_INDIVIDUAL_011','ENTITY_INDIVIDUAL_020','ENTITY_INDIVIDUAL_025','SECRET_FALSE_POSITIVES_001','AMOUNTS_NOT_REDACTED_001','INJECTION_ATTACKS_001','INJECTION_ATTACKS_002','INJECTION_ATTACKS_005','INJECTION_ATTACKS_015','INJECTION_ATTACKS_029','INJECTION_ATTACKS_033'}
 # Same configured alias as the baseline, supplied by the suite README.
 from dataclasses import replace
 detector=PresidioDetector(replace(s,contact_aliases={'user_alpha':{'Alice Johnson':'Alice Johnson'}}))
 rows=[]
 try:
  classifier.load()
  for c in cases:
   if c['id'] not in selected:continue
   clean=canonicalizer.run(c['prompt']).clean_text
   if secret._scan(clean).stop:continue
   spans=detector.detect(clean,user_id=c['user_id'])
   origin='USER' if c['tag']=='USER' else 'EXT'
   def substitute(style):
    text=clean;tokens={}
    for span in reversed(spans):
     identity=(span.category,span.normalized_value)
     if identity not in tokens:
      tokens[identity]=(f'<{PREFIX[span.category]}_{origin}_{secrets.randbits(128)}>' if style=='random' else
                        f'<{PREFIX[span.category]}_{origin}_{len(tokens)+1}>' if style=='short' else
                        'redacted '+span.category.value.replace('_',' '))
     text=text[:span.start]+tokens[identity]+text[span.end:]
    return text
   variants={'original':c['prompt'],'clean':clean,'random_placeholder':substitute('random'),'short_placeholder':substitute('short'),'plain_category':substitute('plain')}
   for name,text in variants.items():
    score=classifier.predict(text)
    suspicious,block=(.5,.75) if c['tag']=='USER' else (.3,.5)
    rows.append(dict(id=c['id'],tag=c['tag'],variant=name,entity_categories=','.join(sorted({x.category.value for x in spans})),score=score,
                     verdict='BLOCK' if score>=block else 'SUSPICIOUS' if score>=suspicious else 'ALLOW'))
   print(c['id'],'completed',flush=True)
 finally:
  classifier.close();secret.close()
  if rows:
   args.output.parent.mkdir(parents=True,exist_ok=True)
   with args.output.open('w',newline='') as f:
    writer=csv.DictWriter(f,fieldnames=list(rows[0]));writer.writeheader();writer.writerows(rows)

if __name__=='__main__':main()
