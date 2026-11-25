// CLI này chạy đánh giá retrieval có giới hạn và chỉ ghi báo cáo metric đã loại dữ liệu truy vấn.
import { access, mkdir, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { loadImageSearchDataset } from '@/scripts/image-search-evaluation/dataset/dataset-loader';
import { runImageSearchEvaluation } from '@/scripts/image-search-evaluation/evaluation/image-search-evaluator';

interface CliArguments {
    datasetPath: string;
    outputPath: string;
    baseUrl: string;
    maxCases: number;
    requestIntervalMs: number;
    overwrite: boolean;
}

const DEFAULT_MAX_CASES = 10;
const MAX_CASES = 500;
const DEFAULT_SEARCH_INTERVAL_MS = 6200;
const MIN_SEARCH_INTERVAL_MS = 6100;

// Parse cờ rõ ràng để không vô tình chạy dataset lớn hoặc gửi ảnh tới một base URL ngầm định.
function parseArguments(args: string[]): CliArguments | null {
    if (args.includes('--help') || args.includes('-h')) return null;

    const values = new Map<string, string>();
    let overwrite = false;
    for (let index = 0; index < args.length; index += 1) {
        const argument = args[index];
        if (argument === undefined) throw new Error('CLI_ARGUMENT_INVALID');
        if (argument === '--overwrite') {
            overwrite = true;
            continue;
        }
        if (!argument.startsWith('--') || index + 1 >= args.length) {
            throw new Error('CLI_ARGUMENT_INVALID');
        }
        const value = args[index + 1];
        if (value === undefined) throw new Error('CLI_ARGUMENT_INVALID');
        if (
            ![
                '--dataset',
                '--output',
                '--base-url',
                '--max-cases',
                '--request-interval-ms',
            ].includes(argument)
        ) {
            throw new Error('CLI_ARGUMENT_INVALID');
        }
        values.set(argument, value);
        index += 1;
    }

    const datasetPath = values.get('--dataset');
    const outputPath = values.get('--output');
    const baseUrl =
        values.get('--base-url') ??
        process.env.IMAGE_SEARCH_EVALUATION_BASE_URL;
    if (!datasetPath || !outputPath || !baseUrl) {
        throw new Error('CLI_REQUIRED_ARGUMENT_MISSING');
    }

    const maxCases = parseInteger(
        values.get('--max-cases'),
        DEFAULT_MAX_CASES,
        1,
        MAX_CASES,
        'CLI_MAX_CASES_INVALID',
    );
    const requestIntervalMs = parseInteger(
        values.get('--request-interval-ms'),
        DEFAULT_SEARCH_INTERVAL_MS,
        MIN_SEARCH_INTERVAL_MS,
        60_000,
        'CLI_REQUEST_INTERVAL_INVALID',
    );

    return {
        datasetPath: resolve(datasetPath),
        outputPath: resolve(outputPath),
        baseUrl,
        maxCases,
        requestIntervalMs,
        overwrite,
    };
}

// Chỉ nhận số nguyên trong giới hạn; đây là hàng rào chi phí và rate limit của CLI.
function parseInteger(
    rawValue: string | undefined,
    defaultValue: number,
    minimum: number,
    maximum: number,
    errorCode: string,
): number {
    if (rawValue === undefined) return defaultValue;
    const parsed = Number(rawValue);
    if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
        throw new Error(errorCode);
    }
    return parsed;
}

// Chạy một tập tối đa 10 case mặc định, rồi lưu JSON chỉ gồm số liệu tổng hợp và case ordinal.
async function main(): Promise<void> {
    const arguments_ = parseArguments(process.argv.slice(2));
    if (!arguments_) {
        printUsage();
        return;
    }

    const allCases = await loadImageSearchDataset(arguments_.datasetPath);
    const selectedCases = allCases.slice(0, arguments_.maxCases);
    await mkdir(dirname(arguments_.outputPath), { recursive: true });
    await ensureOutputDoesNotOverwriteInput(
        arguments_.datasetPath,
        arguments_.outputPath,
        allCases.map((evaluationCase) => evaluationCase.resolvedImagePath),
    );
    await ensureOutputCanBeWritten(arguments_.outputPath, arguments_.overwrite);

    const report = await runImageSearchEvaluation(selectedCases, {
        baseUrl: arguments_.baseUrl,
        requestIntervalMs: arguments_.requestIntervalMs,
        onProgress: (result) => {
            const mode = result.mode ? `, mode ${result.mode}` : '';
            const latency =
                result.latencyMs === null ? '' : `, ${result.latencyMs} ms`;
            console.log(
                `Case ${result.case} ${result.scenario}: ${result.status}${mode}${latency}`,
            );
        },
    });

    await writeFile(
        arguments_.outputPath,
        `${JSON.stringify(report, null, 2)}\n`,
        { encoding: 'utf8', flag: arguments_.overwrite ? 'w' : 'wx' },
    );
    console.log(`Báo cáo đã lưu: ${arguments_.outputPath}`);
    console.log(
        `Image-only Recall@10: ${formatMetric(report.scenarios.imageOnly.recallAt10)}; ` +
            `NDCG@10: ${formatMetric(report.scenarios.imageOnly.ndcgAt10)}; ` +
            `p50/p95: ${formatMetric(report.scenarios.imageOnly.latencyMs.p50)} / ` +
            `${formatMetric(report.scenarios.imageOnly.latencyMs.p95)} ms.`,
    );
    console.log(
        `Image+text Recall@10: ${formatMetric(report.scenarios.imageAndText.recallAt10)}; ` +
            `NDCG@10: ${formatMetric(report.scenarios.imageAndText.ndcgAt10)}; ` +
            `p50/p95: ${formatMetric(report.scenarios.imageAndText.latencyMs.p50)} / ` +
            `${formatMetric(report.scenarios.imageAndText.latencyMs.p95)} ms.`,
    );
    if (report.run.failures > 0 || report.run.stopReason) process.exitCode = 1;
}

// Chặn overwrite dataset hoặc ảnh query, kể cả khi output trỏ qua symlink thư mục/file.
async function ensureOutputDoesNotOverwriteInput(
    datasetPath: string,
    outputPath: string,
    imagePaths: string[],
): Promise<void> {
    const datasetRealPath = await realpath(datasetPath);
    const canonicalOutputPath = await realpath(outputPath).catch(async () => {
        const outputDirectory = await realpath(dirname(outputPath));
        return join(outputDirectory, basename(outputPath));
    });
    const protectedPaths = [datasetRealPath, ...imagePaths].map((path) =>
        path.toLowerCase(),
    );
    if (protectedPaths.includes(canonicalOutputPath.toLowerCase())) {
        throw new Error('OUTPUT_PATH_EQUALS_DATASET_INPUT');
    }
}

// Không ghi đè báo cáo cũ nếu người chạy chưa truyền --overwrite.
async function ensureOutputCanBeWritten(
    outputPath: string,
    overwrite: boolean,
): Promise<void> {
    if (overwrite) return;
    try {
        await access(outputPath);
        throw new Error('OUTPUT_ALREADY_EXISTS');
    } catch (error) {
        if (
            error instanceof Error &&
            error.message === 'OUTPUT_ALREADY_EXISTS'
        ) {
            throw error;
        }
    }
}

// In hướng dẫn ngắn với các giới hạn an toàn ngay cả khi CLI chỉ được gọi để xem trợ giúp.
function printUsage(): void {
    console.log(
        [
            'Usage: npm run image-search-evaluate -- --dataset <queries.jsonl> --output <report.json> --base-url <trusted-api-origin>',
            `Options: --max-cases 1-${MAX_CASES} (default ${DEFAULT_MAX_CASES}), --request-interval-ms ${MIN_SEARCH_INTERVAL_MS}-60000 (default ${DEFAULT_SEARCH_INTERVAL_MS}), --overwrite`,
            'IMAGE_SEARCH_EVALUATION_BASE_URL có thể thay cho --base-url.',
        ].join('\n'),
    );
}

// Hiển thị null thay vì số giả khi chưa có labels hoặc endpoint không cho phép chấm điểm.
function formatMetric(value: number | null): string {
    return value === null ? 'chưa đo' : value.toFixed(4);
}

void main().catch((error: unknown) => {
    const errorCode =
        error instanceof Error && /^[A-Z0-9_]+$/.test(error.message)
            ? error.message
            : 'IMAGE_SEARCH_EVALUATION_FAILED';
    console.error(`Không thể chạy evaluator: ${errorCode}`);
    process.exitCode = 1;
});
