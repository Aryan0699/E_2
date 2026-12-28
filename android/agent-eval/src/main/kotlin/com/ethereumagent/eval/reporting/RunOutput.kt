package com.ethereumagent.eval.reporting

import com.ethereumagent.eval.evidence.CaseRecord
import com.ethereumagent.eval.evidence.RunMeta
import com.ethereumagent.eval.model.RecordJson
import java.io.File
import java.time.Instant
import kotlinx.serialization.json.JsonElement

/**
 * The run's folder, laid out like the desktop's data/ tree:
 *
 *     <root>/
 *       run.json                      run metadata (lint, device, model)
 *       run.framework.log             run-level framework log
 *       logs/NN-<CASE>-<runId>.framework.log
 *       logs/NN-<CASE>-<runId>.core.log
 *       results/runs/<runId>.json     sanitised case records
 *       reports/<stamp>-<suite>.txt   human report
 *       summaries/<stamp>-<suite>.json
 *       perf/samples.csv              RAM / CPU / threads / thermal sampled on the phone while the suite ran
 *       perf/checkpoints.jsonl        named marks (run, case, repetition, turn) with a full snapshot each
 *       perf/meta.json                device cores, RAM, sampling interval, sampler's own cost
 *       reports/<stamp>-<suite>.system.txt, summaries/...system.json, perf/{turns,modules,cases}.csv  (host-rendered)
 */
class RunOutput(val root: File) {
    val logs = File(root, "logs")
    val runs = File(root, "results/runs")
    val reports = File(root, "reports")
    val summaries = File(root, "summaries")
    /** System overhead: samples.csv, checkpoints.jsonl, meta.json (written on the phone) and the CSV tables the host adds. */
    val perf = File(root, "perf")
    val runLog = File(root, "run.framework.log")
    val metaFile = File(root, "run.json")

    init { listOf(logs, runs, reports, summaries, perf).forEach { it.mkdirs() } }

    fun log(message: String) = append(runLog, message)

    fun append(file: File, message: String) = synchronized(this) {
        file.appendText("${Instant.now()} $message\n")
    }

    fun caseLogs(index: Int, caseId: String, runId: String): Pair<File, File> {
        val base = "%02d-%s-%s".format(index, safe(caseId), runId)
        return File(logs, "$base.framework.log") to File(logs, "$base.core.log")
    }

    fun writeRecord(record: CaseRecord, sanitized: JsonElement): File =
        File(runs, "${record.runId}.json").also { it.writeText(RecordJson.encodeToString(JsonElement.serializer(), sanitized)) }

    fun writeMeta(meta: RunMeta) = metaFile.writeText(RecordJson.encodeToString(RunMeta.serializer(), meta))
    fun writeReport(name: String, text: String): File = File(reports, "$name.txt").also { it.writeText(text) }
    fun writeSummary(name: String, summary: RunSummary): File =
        File(summaries, "$name.json").also { it.writeText(RecordJson.encodeToString(RunSummary.serializer(), summary)) }

    fun relative(file: File): String = file.relativeTo(root).path

    companion object {
        fun safe(name: String) = name.replace(Regex("[^A-Za-z0-9._-]"), "_")

        /** Reads a pulled run back (run.json + results/runs/\*.json) for re-rendering on the host. */
        fun read(root: File): Pair<RunMeta, List<CaseRecord>> {
            val meta = RecordJson.decodeFromString(RunMeta.serializer(), File(root, "run.json").readText())
            val records = File(root, "results/runs").listFiles { f -> f.name.endsWith(".json") }.orEmpty()
                .map { RecordJson.decodeFromString(CaseRecord.serializer(), it.readText()) }
                .sortedBy { it.index }
            return meta to records
        }
    }
}
