"""Build a verified diagnostic copy; never overwrite runtime model artifacts."""
import hashlib,json,shutil,tempfile
from pathlib import Path
from huggingface_hub import hf_hub_download

def main():
 source=Path('input_guardrails/data/models/horizon').absolute()
 manifest=json.loads((source/'guardrails-model.json').read_text())
 root=Path(tempfile.mkdtemp(prefix='guardrails-review-'));model=root/'model';model.mkdir()
 for name,expected in manifest['sha256'].items():
  with (source/name).open('rb') as f:matches=hashlib.file_digest(f,'sha256').hexdigest()==expected
  if matches:(model/name).symlink_to(source/name)
  else:
   downloaded=hf_hub_download(manifest['repository'],name,revision=manifest['revision'],token=False,cache_dir=root/'cache')
   with open(downloaded,'rb') as f:
    if hashlib.file_digest(f,'sha256').hexdigest()!=expected:raise RuntimeError('PINNED_ARTIFACT_HASH_MISMATCH')
   shutil.copyfile(downloaded,model/name)
 (model/'guardrails-model.json').write_text(json.dumps(manifest))
 print(model)
if __name__=='__main__':main()
