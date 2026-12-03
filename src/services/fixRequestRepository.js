const crypto = require('crypto');
const logger = require('../utils/logging');
const { AppDataSource } = require('../db');
const { LessThan } = require('typeorm');
const FixRequestEntity = require('../entities/fix-request.entity');

/**
 * Store one fix request per @veracode-fix comment, expiring after 7 days.
 *
 * @param {Object} context - correlation_id and the GitHub context
 *   (installation_id, repository, ref_name, issue_number, api_url, host)
 * @returns {Promise<Object>} The stored fix request
 * @throws If correlation_id is missing, or the insert fails
 */
async function storeFixRequest(context) {
    try {
        const {
            correlation_id,
            installation_id,
            repository,
            ref_name,
            issue_number,
            api_url,
            host
        } = context;

        if (!correlation_id) {
            throw new Error('correlation_id is required');
        }

        const repository_obj = AppDataSource.getRepository(FixRequestEntity);

        const ttl = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

        const fixRequest = repository_obj.create({
            correlation_id,
            installation_id,
            repository,
            ref_name,
            issue_number,
            api_url,
            host,
            processed: false,
            ttl
        });

        const saved = await repository_obj.save(fixRequest);
        logger.info(
            `[FIX_REQUEST_STORED] correlation=${correlation_id}, repo=${repository}`
        );
        return saved;
    } catch (error) {
        logger.error(
            `[FIX_REQUEST_STORE_ERROR] ${error instanceof Error ? error.message : String(error)}\n${error instanceof Error ? error.stack : ''}`
        );
        throw error;
    }
}

/**
 * Get a fix request by correlation_id; the first check on the unauthenticated /fix-completed.
 *
 * @param {string} correlationId - Correlation ID UUID (PK)
 * @returns {Promise<Object|null>} The fix request, or null if not found
 * @throws If the query fails
 */
async function getFixRequest(correlationId) {
    try {
        const repository = AppDataSource.getRepository(FixRequestEntity);

        const fixRequest = await repository.findOne({
            where: { correlation_id: correlationId }
        });

        if (!fixRequest) {
            logger.warn('[FIX_REQUEST_NOT_FOUND] correlation=' + JSON.stringify(correlationId));
            return null;
        }

        return fixRequest;
    } catch (error) {
        logger.error(`[FIX_REQUEST_RETRIEVE_ERROR] ${error instanceof Error ? error.message : String(error)}\n${error instanceof Error ? error.stack : ''}`);
        throw error;
    }
}

/**
 * Delete every fix request past its TTL, processed or not (fix-request-cleanup-cron-job).
 *
 * @returns {Promise<number>} Number of deleted records
 * @throws If the delete fails
 */
async function deleteExpiredFixRequests() {
    try {
        const repository = AppDataSource.getRepository(FixRequestEntity);
        const now = new Date();

        const result = await repository.delete({
            ttl: LessThan(now)
        });

        logger.info(`[FIX_REQUEST_CLEANUP] Deleted ${result.affected} expired records (TTL < ${now.toISOString()})`);
        return result.affected || 0;
    } catch (error) {
        logger.error(`[FIX_REQUEST_CLEANUP_ERROR] ${error instanceof Error ? error.message : String(error)}\n${error instanceof Error ? error.stack : ''}`);
        throw error;
    }
}

/**
 * Mark a fix request processed, for both fire-and-forget callbacks and polling runs.
 * Conditional on processed = false, so only one concurrent caller claims it.
 *
 * @param {string} correlationId - Correlation ID UUID (PK)
 * @returns {Promise<boolean>} true if this caller claimed it, false if already processed
 * @throws If the update fails
 */
async function claimFixRequest(correlationId) {
    try {
        const repository = AppDataSource.getRepository(FixRequestEntity);

        const result = await repository.update(
            { correlation_id: correlationId, processed: false },
            {
                processed: true,
                completed_date: new Date()
            }
        );

        const claimed = (result.affected || 0) > 0;
        logger.info(`[FIX_REQUEST_CLAIM] correlation=${correlationId}, claimed=${claimed}`);
        return claimed;
    } catch (error) {
        logger.error(`[FIX_REQUEST_CLAIM_ERROR] correlation=${correlationId}: ${error instanceof Error ? error.message : String(error)}\n${error instanceof Error ? error.stack : ''}`);
        throw error;
    }
}

/**
 * Resolve a polling run's correlation_id from the SHA-256 hash its action uploads.
 *
 * @param {string} repository - Repository in "owner/repo" format
 * @param {number|string} issueNumber - Pull request number
 * @param {string} correlationHash - SHA-256 hex digest of the correlation_id
 * @returns {Promise<string|null>} The unprocessed match on that PR, or null (also on query failure)
 */
async function findCorrelationIdByHash(repository, issueNumber, correlationHash) {
    if (!correlationHash) {
        return null;
    }
    try {
        const repo = AppDataSource.getRepository(FixRequestEntity);

        const candidates = await repo.find({
            select: ['correlation_id'],
            where: { repository, issue_number: String(issueNumber), processed: false }
        });

        const match = candidates.find(
            ({ correlation_id }) => crypto.createHash('sha256').update(correlation_id).digest('hex') === correlationHash
        );

        logger.info('[FIX_REQUEST_HASH_LOOKUP] repo=' + JSON.stringify(repository) + ', pr=#' + JSON.stringify(issueNumber) + ', candidates=' + candidates.length + ', matched=' + (!!match));
        return match?.correlation_id ?? null;
    } catch (error) {
        logger.error('[FIX_REQUEST_HASH_LOOKUP_ERROR] repo=' + JSON.stringify(repository) + ', pr=#' + JSON.stringify(issueNumber) + ': ' + (error instanceof Error ? error.message : String(error)) + '\n' + (error instanceof Error ? error.stack : ''));
        return null;
    }
}

module.exports = {
    storeFixRequest,
    getFixRequest,
    findCorrelationIdByHash,
    claimFixRequest,
    deleteExpiredFixRequests
};