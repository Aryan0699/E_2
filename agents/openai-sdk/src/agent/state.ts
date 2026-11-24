 // state.ts – holds the in‑memory list of built transaction objects
 //
 // The array is cleared on a failed simulation and kept on success.
 let builtTxns: any[] = [];

 /** Add a transaction object returned by build_txn / build_smart_txn */
 export const addBuiltTxn = (txn: any): void => {
   builtTxns.push(txn);
 };

 /** Remove all stored transactions – used after a failed simulation */
 export const clearBuiltTxns = (): void => {
   builtTxns = [];
 };

 /** Retrieve the current array – passed to orchestrator / executor */
 export const getBuiltTxns = (): any[] => builtTxns;
