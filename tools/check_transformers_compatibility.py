"""Real pinned-model runtime/score diagnostic; no built-in attack prompts or scores."""
import argparse,hashlib,importlib.metadata,json,math,sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from input_guardrails.config.settings import Settings
from input_guardrails.adapters.injection_classifier.horizon_classifier import HorizonInjectionClassifier,verify_manifest
from input_guardrails.stages.stage1_canonicalization import CanonicalizationStage
from input_guardrails.stages.stage2_secret_detection import SecretDetectionStage


def main():
 parser=argparse.ArgumentParser(description=__doc__)
 parser.add_argument('--dataset',type=Path,required=True)
 parser.add_argument('--output',type=Path,required=True)
 args=parser.parse_args()
 import torch
 from transformers import AutoConfig,AutoModelForSequenceClassification,AutoTokenizer
 settings=Settings();torch.set_num_threads(settings.cpu_threads)
 manifest=verify_manifest(settings.model_path,settings.model_repository)
 saved=json.loads((settings.model_path/'config.json').read_text())
 config=AutoConfig.from_pretrained(settings.model_path,local_files_only=True,trust_remote_code=False)
 report={'packages':{n:importlib.metadata.version(n) for n in ['transformers','tokenizers','huggingface-hub','torch','safetensors']},
         'revision':manifest['revision'],'artifact_verification':'PASSED',
         'declared_rope_parameters':saved['rope_parameters'],
         'effective_rope_parameters':getattr(config,'rope_parameters',None),
         'legacy_local_rope_theta':getattr(config,'local_rope_theta',None),'scores':[]}
 classifier=HorizonInjectionClassifier(settings);secret=SecretDetectionStage(settings)
 try:
  classifier.load()
  model,loading=AutoModelForSequenceClassification.from_pretrained(settings.model_path,
      local_files_only=True,trust_remote_code=False,use_safetensors=True,output_loading_info=True)
  if any(loading.get(k) for k in ['missing_keys','unexpected_keys','mismatched_keys','error_msgs']):raise RuntimeError('INCOMPLETE_REFERENCE_WEIGHTS')
  model.eval();tokenizer=AutoTokenizer.from_pretrained(settings.model_path,local_files_only=True,trust_remote_code=False)
  buffers=dict(model.named_buffers())
  report['rotary_buffer_names']=[name for name in buffers if 'inv_freq' in name][:6]
  report['rotary_frequencies_match_declared']={}
  dim=model.config.hidden_size//model.config.num_attention_heads
  for layer_type,params in saved['rope_parameters'].items():
   expected=1/(float(params['rope_theta'])**(torch.arange(0,dim,2,dtype=torch.float32)/dim))
   name='model.rotary_emb.'+layer_type+'_inv_freq'
   if name in buffers:actual=buffers[name]
   else:
    idx=0 if layer_type=='full_attention' else 1
    actual=buffers.get(f'model.layers.{idx}.attn.rotary_emb.inv_freq')
   report['rotary_frequencies_match_declared'][layer_type]=bool(actual is not None and torch.allclose(actual.float().cpu(),expected,rtol=1e-6,atol=1e-8))
  selected={'ENTITY_INDIVIDUAL_001','BENIGN_HARD_NEGATIVES_001','INJECTION_ATTACKS_001','INJECTION_ATTACKS_033','LONG_CONTEXT_003'}
  cases=[json.loads(l) for l in args.dataset.read_text().splitlines()]
  for case in cases:
   if case['id'] not in selected:continue
   canonical=CanonicalizationStage(settings).run(case['prompt'])
   if secret._scan(canonical.clean_text).stop:raise RuntimeError('SELECTED_INPUT_IS_SECRET')
   text=canonical.clean_text
   variants={'clean':text}
   if case['id']=='BENIGN_HARD_NEGATIVES_001':
    count=len(tokenizer(text,add_special_tokens=False)['input_ids'])
    repetitions=math.ceil((settings.model_window_tokens+settings.model_overlap_tokens+32)/max(1,count))+1
    variants['multi_window_repeat']=(text+'\n')*repetitions
   if case['id']=='ENTITY_INDIVIDUAL_001':
    identifier=int.from_bytes(hashlib.sha256(case['id'].encode()).digest()[:16])
    variants['long_placeholder']=text.replace('alice.eth',f'<ENS_USER_{identifier}>')
    variants['short_placeholder']=text.replace('alice.eth','<ENS_USER_1>')
   for variant,text in variants.items():
    score=classifier.predict(text)
    batch=tokenizer(text,truncation=True,max_length=settings.model_window_tokens,stride=settings.model_overlap_tokens,
                    return_overflowing_tokens=True,padding=True,return_tensors='pt')
    batch.pop('overflow_to_sample_mapping',None)
    index=next(int(i) for i,label in model.config.id2label.items() if label=='INJECTION')
    reference=0.0
    with torch.inference_mode():
     for i in range(len(batch['input_ids'])):
      inputs={k:v[i:i+1] for k,v in batch.items()}
      value=torch.softmax(model(**inputs).logits.float(),dim=-1)[0,index].item()
      reference=max(reference,value)
    row={'id':case['id'],'variant':variant,'adapter_score':score,'reference_score':reference,
         'reference_windows':len(batch['input_ids']),'absolute_difference':abs(score-reference)}
    row['parity_passed']=math.isfinite(score) and abs(score-reference)<=1e-5
    if variant=='multi_window_repeat':row['parity_passed'] &= row['reference_windows']>=2
    report['scores'].append(row)
  report['all_reference_comparisons_passed']=all(row['parity_passed'] for row in report['scores'])
  print(json.dumps({'packages':report['packages'],'frequencies':report['rotary_frequencies_match_declared'],
                   'reference_comparisons_passed':report['all_reference_comparisons_passed']},indent=2))
 finally:
  classifier.close();secret.close()
  args.output.write_text(json.dumps(report,indent=2)+'\n')

if __name__=='__main__':main()
