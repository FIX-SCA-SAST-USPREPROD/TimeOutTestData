const { HttpStatusCode} = require("axios");
const { createProbot } = require("./probot-octokit");
const { getJwtTokenByConfig, importVeracodeRepo, encryptSecret, getSrcclrUrl, mergeOrgStatus, decryptSensitiveFields,
 isHostExist, buildOrgInstallationResponse,
    readVeracodeConfigFile,
    triggerManualPushEvent,
    validateManualScanInput,
    buildManualPushPayload,
    buildManualPushHeaders,
    removeNullAndUndefined,
    getHostNameFromUrl,
    toNullableDate,
} = require("../utils/util");
const { probotAppExist, createVeracodeRepo, getPublicKey, createOrUpdateSecret, fetchOrganizations, fetchAppDetails,
    fetchRepoByName, fetchOrganizationById, fetchOrgAppInstallations, fetchUserOrganizationsMembership, uninstallApp, deleteRepository
} = require("./githubService");
const { AppStatus, Region, Status, SecretConstant, ScmProvider, LinkStatus} = require("../constant");
const { fetchGhesHostByVeracodeOrgId, upsertHost, insertProbotAppDetails, insertSecretData, fetchProbotAppDetailsByHostName, fetchSecretsByHostName, upsertOrganization, fetchOrganizationDetails, fetchOrganizationDetailById, fetchOrganizationByOrgId, insertScanAudit, updateScanAudit,
    fetchOrganizationDetailsById, fetchSecret, updateGhesHostById, updateProbotAppDetailsByHostId, updateOrganizationsByHostId, updateSecretByHostId, removeSecretsByUpdatedDate, upsertScans, upsertBulkOrganizations, fetchOrganizationsByAppStatusAndOrgIds, getScansForSha, fetchAllOrganizationsFromDB
} = require("./dbServices");
const logger = require("../utils/logging");
const { validateCredentials} = require("./veracodeService");
const appConfig = require('../app-config');
const probotConfigCache = require("../utils/probotConfigCache");
const { getRepoDetails, getLatestCommitShaByBranch, getAllOrgRepos } = require("./github-client");
const { updateScanStatusToScheduledService, syncInstallationManager, syncUninstallationManager } = require("./scheduled-scan-service");
const {  TriggerBy } = require("../entities/scanAudit.entity");

const getJwtTokenAndConfig = async (hostName) => {
    const responseData = {};
    try {
        const hostRes = await isHostExist(hostName);
        if(!hostRes.isHostExist) {
            responseData.error = {
                status: HttpStatusCode.BadRequest,
                message: hostRes.message
            };
            return responseData;
        }

        const config = await getConfigByHost(hostName);

        if (!config || !config?.probotapp?.appId || !config?.probotapp?.privateKey) {
            logger.error(`Missing or invalid ${JSON.stringify(config?.probotapp?.slug)} app config for hostName: ${JSON.stringify(hostName)}`);
            responseData.error = {
                status: HttpStatusCode.NotFound,
                message: `Invalid or missing app config for ${hostName}`
            };
            return responseData;
        }

        const probotappConfig = decryptSensitiveFields(config?.probotapp);
        const jwtToken = getJwtTokenByConfig(probotappConfig.appId, probotappConfig.privateKey);

        if (!jwtToken) {
            logger.error(`Failed to generate JWT token for ${JSON.stringify(config?.probotapp?.slug)} app of hostName: ${JSON.stringify(hostName)}`);
            responseData.error = {
                status: HttpStatusCode.InternalServerError,
                message: "JWT token generation failed."
            };
            return responseData;
        }

        responseData.jwtToken = jwtToken;
        responseData.config = config;
        logger.info(`JWT token and config successfully retrieved for hostName: ${JSON.stringify(hostName)}`);
    } catch (error) {
        logger.error(`Error generating JWT token for hostName ${JSON.stringify(hostName)}: ${JSON.stringify(error.stack || error.message || error)}`);
        responseData.error = {
            status: HttpStatusCode.InternalServerError,
            message: "Error generating JWT token",
            error: error instanceof Error ? error.message : String(error)
        };
    }
    return responseData;
};

const appExist = async (hostName) => {
    logger.info(`Initiating process to verify app exist or not for  ${JSON.stringify(hostName)} hostName.`);
    try {
        const { jwtToken, config, error } = await getJwtTokenAndConfig(hostName);

        if (error) {
            return error;
        }

        const probotAppExistData = await probotAppExist(hostName, jwtToken);
        // If the app is not installed in the user's GitHub account, remove all host-related records from the database
        if (probotAppExistData?.status !== HttpStatusCode.Ok && probotAppExistData?.status !== HttpStatusCode.Forbidden)
            await cleanUpDetailsFromDatabase(config?.id, hostName);
        return probotAppExistData;
    } catch (error) {
        logger.error(`Unexpected error during app existence check for ${JSON.stringify(hostName)}: ${JSON.stringify(error.stack || error.message || error)}`);
        return {
            status: 500,
            message: "Processing error during app existence check",
            error: error instanceof Error ? error.message : String(error)
        };
    }
};

const cleanUpDetailsFromDatabase = async (hostId, hostName) => {
    const dataToUpdate = { status: Status.Deleted };
    const number = probotConfigCache.del(hostName);
    number === 1 ? logger.info(`Clear the cache for ${JSON.stringify(hostName)} host`) : logger.warn(`No data found for ${JSON.stringify(hostName)} host in the cache`)

    const dbOperations = [
        {
            functionToExecute: updateGhesHostById,
            label: "host detail"
        },
        {
            functionToExecute: updateOrganizationsByHostId,
            label: "organization"
        },
        {
            functionToExecute: updateProbotAppDetailsByHostId,
            label: "probot app details"
        },
        {
            functionToExecute: updateSecretByHostId,
            label: "secret details"
        }
    ];

    const results = await Promise.allSettled(
        dbOperations.map(task => task.functionToExecute(installationId, hostName, dataToUpdate))
    );

    results.forEach((result, index) => {
        const { label } = dbOperations[index];
        if (result.status === "rejected") {
            const error = result.reason;
            logger.error(
                `Unexpected error during cleaning the ${JSON.stringify(label)} related to ${JSON.stringify(hostName)} host: ${JSON.stringify(error.stack || error.message || error)}`
            );
        } else {
            logger.info(`Successfully cleaned ${JSON.stringify(label)} for host: ${JSON.stringify(hostName)}`);
        }
    });
}

const validateVeracodeCredentials = async (hostName, veracodeApiId, veracodeApiKey, region) => {
    logger.info(`Starting validation of Veracode credentials for hostName: ${JSON.stringify(hostName)}`);
    const {selfUserUri, veracodeEuBaseUri, veracodeUsBaseUri, veracodeComBaseUri} = appConfig();
    const scaAgentUrlMap = {
        [Region.EU]: veracodeEuBaseUri,
        [Region.US]: veracodeUsBaseUri,
        [Region.COM]: veracodeComBaseUri
    };
    const response = await validateCredentials(hostName, veracodeApiId, veracodeApiKey, scaAgentUrlMap[region], selfUserUri);
    logger.debug(`Validation response for the hostName ${JSON.stringify(hostName)}: ${JSON.stringify(response)}`);

    if (response?.status === 401) {
        return {
            status: response?.status,
            message: `Veracode credentials are not valid for organization`
        };
    }
    if (response.status === 200) {
        const expirationDate = response?.data?.api_credentials?.expiration_ts ? new Date(response?.data?.api_credentials?.expiration_ts) : null;
        const currentDate = new Date();

        if (expirationDate && expirationDate < currentDate) {
            logger.warn(`The Veracode credentials for host ${JSON.stringify(hostName)} expired on ${JSON.stringify(expirationDate)}.`);
            return {
                status: 401,
                message: `Veracode credentials are expired`
            };
        }

        return {
            status: response?.status,
            message: `Veracode credentials are valid`
        };
    }

    logger.warn(`Unexpected response from Veracode API while validating veracode credentials for the hostName ${JSON.stringify(hostName)} : ${JSON.stringify(response?.error)}`);
    return {
        status: response?.status,
        message: `Unexpected response from Veracode API while validating veracode credentials.`,
        error: response?.error
    };
}

const storeCredentials = async (reqObject) => {
    const {hostName, accessToken, veracodeApiId, veracodeApiKey, scaToken, region, veracodeOrganizationId, veracodeUserId, organizationId, organizationName} = reqObject;
    try {

        const response = await fetchOrganizationById(hostName, accessToken, organizationId);
        if (response.status !== HttpStatusCode.Ok)
            return response;

        let secretData = {}
        // Validate Veracode credentials if both are provided
        if (veracodeApiId && veracodeApiKey) {
            const validateResponse = await validateVeracodeCredentials(hostName, veracodeApiId, veracodeApiKey, region);
            if (validateResponse.status !== 200) {
                return validateResponse;
            }
            secretData.veracodeApiId = veracodeApiId;
            secretData.veracodeApiKey = veracodeApiKey;
        }

        if (scaToken) {
            secretData.scaToken = scaToken;
        }
        secretData.accessToken = accessToken;
        secretData.hostName = hostName;
        secretData.organizationId = organizationId;

        if(appConfig().github_hostName !== hostName)
            await upsertHost({hostName, region, veracodeOrganizationId, veracodeUserId});

        await upsertOrganization({hostName, region, organizationId, name: organizationName, veracodeOrganizationId, veracodeUserId});
        await insertSecretData(secretData);
        return {
            status: HttpStatusCode.Ok,
            message: `All credentials and tokens have been successfully saved for host ${hostName}.`,
        };
    } catch (error) {
        const errorMessage = `An error occurred while saving credentials for hostName ${JSON.stringify(hostName)}`;
        logger.error(`${errorMessage}, ${JSON.stringify(error.stack || error.message || error)}`);
        return {
            status: 500,
            message: error.message ?? errorMessage,
            error: error instanceof Error ? error.message : String(error)
        };
    }
}

const setupOrganizationForScan = async (organizationData) => {
    const {name: organizationName, hostName} = organizationData;
    const workflowRepo = appConfig().defaultOrganisationRepositoryName;
    try {
        logger.info(`Starting installation process for organization ${JSON.stringify(organizationName)} on host ${JSON.stringify(hostName)}.`);

        // Step 1: Insert or update the organization entry in the database
        const insertRes = await insetOrganizationDetail(organizationData);
        if (!insertRes.data)
            return await prepareResponse(insertRes.data, HttpStatusCode.NotFound, insertRes.message, insertRes.error, AppStatus.Failed);

        organizationData = { ...insertRes.data, hostName, name: organizationName };

        // Step 2: Fetch secrets from database using host name
        const secretsRes = await fetchSecretDetailByHostName(hostName, organizationData.organizationId);
        if (!secretsRes.data)
            return await prepareResponse(organizationData, HttpStatusCode.NotFound, secretsRes.message, secretsRes.error, AppStatus.Failed);

        // Step 3: Create Veracode workflow repository under the organization
        const createRepoResponse = await createVeracodeRepo(hostName, secretsRes.data?.accessToken, organizationName, workflowRepo);
        if (!(createRepoResponse.status === HttpStatusCode.Created || createRepoResponse.status === HttpStatusCode.UnprocessableEntity))
            return await prepareResponse(organizationData, createRepoResponse.status, createRepoResponse.message, createRepoResponse.error, AppStatus.Failed);
        if (createRepoResponse.status === HttpStatusCode.Created)
            organizationData.veracodeWorkflowRepoId = createRepoResponse?.data?.id;
        if (createRepoResponse.status === HttpStatusCode.UnprocessableEntity) {
            const repoDetail = await fetchRepoByName(hostName, secretsRes.data?.accessToken, organizationName, workflowRepo);
            if (repoDetail.status === HttpStatusCode.Ok)
                organizationData.veracodeWorkflowRepoId = repoDetail?.data?.id;
        }

        //Import workflow and set secrets in parallel
        const [importVeracodeResponse, setSecretRes] = await Promise.all([
            importVeracodeRepo(hostName, secretsRes.data?.accessToken, organizationName, workflowRepo),
            setSecretToOrganization(hostName, secretsRes.data?.accessToken, organizationName, workflowRepo, secretsRes.data)
        ]);

        // Handle import repo failure
        if (!importVeracodeResponse.success) {
            return await prepareResponse(organizationData, HttpStatusCode.InternalServerError, importVeracodeResponse.message, importVeracodeResponse.error, AppStatus.Failed);
        }

        // Handle secret failure
        if (!setSecretRes.success) {
            return await prepareResponse(organizationData, setSecretRes.status, setSecretRes.message, setSecretRes.error, AppStatus.Failed);
        }

        const {organizationId, installationId, veracodeOrganizationId, veracodeUserId} = organizationData;
        const scmProvider = hostName === appConfig().github_hostName ? ScmProvider.githubCloud : ScmProvider.githubGhes;
        syncInstallationManager(organizationName, organizationId, installationId, veracodeOrganizationId, veracodeUserId, scmProvider);
        organizationData.linkStatus = LinkStatus.Linked;
        logger.info(`Installation completed successfully for organization ${JSON.stringify(organizationName)} on host ${JSON.stringify(hostName)}.`);
        return await prepareResponse(organizationData, setSecretRes.status, null, setSecretRes.message, AppStatus.Installed);
    } catch (error) {
        logger.error(`Error while setting up organization ${JSON.stringify(organizationData?.name)} on host ${JSON.stringify(hostName)}:`, error);
        return await prepareResponse(organizationData, HttpStatusCode.InternalServerError, `Error while processing to import veracode repo and set secrete.`, `Error while processing to import veracode repo and set secrete for ${hostName} hostName.`, AppStatus.Failed);
    }
};

const fetchSecretDetailByHostName = async (hostName, organizationId) => {
    const responseData = {};
    try {
        responseData.data = await fetchSecretsByHostName(hostName, organizationId);
        responseData.message = responseData.data ?? 'Secret not found.';
    } catch (error) {
        logger.error(`Error while retrieving secret details for the ${JSON.stringify(hostName)} hostName : ${JSON.stringify(error.stack || error)}`);
        responseData.message = responseData.data ?? 'Error while retrieving secret details.';
        responseData.error = responseData.data ?? `Error while retrieving secret details : ${error}.`;
    }
    return responseData;
}

const insetOrganizationDetail = async (organizationData) => {
    const responseData = {};
    try {
        responseData.data = await upsertOrganization(organizationData);
    } catch (error) {
        logger.error(`Error while inserting ${JSON.stringify(organizationData.name)} organization details for the ${JSON.stringify(organizationData.hostName)} hostName : ${JSON.stringify(error.stack || error)}`);
        responseData.message = responseData.data ?? 'Error while inserting organization details.';
        responseData.error = responseData.data ?? `Error while inserting organization details : ${error}.`;
    }
    return responseData;
}

const setSecretToOrganization = async (hostName, accessToken, organizationName, repoName, secret) => {
    const publicKeyResponse = await getPublicKey(hostName, accessToken, organizationName, repoName);

    if (publicKeyResponse.status !== HttpStatusCode.Ok) return publicKeyResponse;

    const {key: publicKey, key_id} = publicKeyResponse.data;
    const {veracodeApiKey, veracodeApiId, scaToken, region} = secret;
    const veracodeSecrets = [];

    if (veracodeApiKey && veracodeApiId) {
        veracodeSecrets.push(
            {key: SecretConstant.veracodeApiKey, value: veracodeApiKey},
            {key: SecretConstant.veracodeApiId, value: veracodeApiId}
        );
    }

    if (scaToken) {
        veracodeSecrets.push(
            {key: SecretConstant.scaAgentToken, value: scaToken},
            {key: SecretConstant.scaAgenUrl, value: getSrcclrUrl(region)}
        );
    }

    const results = await Promise.allSettled(
        veracodeSecrets.map(async ({key: name, value}) => {
            try {
                const encryptedValue = await encryptSecret(publicKey, value);

                const secretResponse = await createOrUpdateSecret(hostName, accessToken, organizationName, repoName, encryptedValue, key_id, name);

                if (![HttpStatusCode.Created, HttpStatusCode.NoContent].includes(secretResponse.status)) {
                    return {
                        success: false,
                        name,
                        status: secretResponse.status,
                        message: secretResponse.message,
                        error: secretResponse.error
                    };
                }

                return {success: true, name};

            } catch (error) {
                logger.error(`Error while create/update secrete to ${JSON.stringify(organizationName)} for ${JSON.stringify(hostName)} hostName. : ${JSON.stringify(error.stack || error)}`)
                return {success: false, name, error: error.message || `Unhandled error setting secret "${name}"`};
            }
        })
    );

    const failedSecretNames = results
        .filter(result => result.status === 'fulfilled' && !result.value.success)
        .map(result => result.value.name);

    if (failedSecretNames.length > 0) {
        const errorMessage = `${failedSecretNames.join(', ')} failed to add.`;

        return {
            status: HttpStatusCode.InternalServerError,
            success: false,
            message: errorMessage
        };
    }

    return {
        status: HttpStatusCode.Ok,
        success: true,
        message: 'All secrets added successfully.'
    };
};

const prepareResponse = async (organizationData, status, message, error, appStatus) => {
    organizationData.appStatus = appStatus;
    organizationData.reason = message;
    await upsertOrganization(organizationData);
    return {
        status: status,
        data: null,
        message: message,
        error: error
    };
}

const prepareUpdateResponse = async (organizationData, status, message, error, appStatus, formattedResults, hostName) => {
    organizationData.appStatus = appStatus;
    organizationData.reason = message;
    organizationData.hostName = hostName;
    await upsertOrganization(organizationData);
    return {
        appStatus: appStatus === AppStatus.Installed ? AppStatus.Updated : appStatus,
        name: organizationData.name,
        status: status,
        reason: message,
        error,
        secrets: formattedResults
    };
}

const getHostByVeracodeOrgId = async (veracodeOrganizationId, veracodeUserId) => {
    try {
        const hosts = await fetchGhesHostByVeracodeOrgId(veracodeOrganizationId, veracodeUserId);
        return {
            status: HttpStatusCode.Ok,
            data: hosts
        };
    } catch (error) {
        logger.error(`Error retrieving hosts for Veracode Organization ID: ${JSON.stringify(veracodeOrganizationId)} — ${JSON.stringify(error.stack || error.message || error)}`);
        return {
            status: HttpStatusCode.InternalServerError,
            message: 'Failed to retrieve host details due to an unexpected error.',
            error: error instanceof Error ? error.message : String(error),
            data: []
        };
    }
}

const fetchAllOrganizations = async (hostName, userPat) => {
    let page = 1;
    const limit = 100; // Max limit of the api to fetch organizations per page
    let allOrganizations = [];
    let hasNextPage = true;

    const response = {
        status: HttpStatusCode.Ok,
        data: []
    }

    while (hasNextPage) {
        const apiRes = await fetchOrganizations(hostName, userPat, page, limit);
        if (apiRes.status !== HttpStatusCode.Ok) return apiRes;

        allOrganizations = allOrganizations.concat(apiRes?.data);

        if (apiRes?.hasNextPage) page++;
        else hasNextPage = false;
    }

    response.data = allOrganizations
    logger.info(`Fetched ${JSON.stringify(allOrganizations?.length)} organizations for ${JSON.stringify(hostName)} host.`);
    return response;
}

const getOrganizations = async (hostName, userPat, page, limit, veracodeOrganizationId, veracodeUserId) => {
    logger.info(`Executing process to get organization/s for hostName : ${JSON.stringify(hostName)}`);

    if(!userPat) {
        const encryptedSecretData = await fetchSecret(hostName, veracodeOrganizationId);
        const secretData = decryptSensitiveFields(encryptedSecretData);
        userPat = secretData?.accessToken
    }

    const allOrganizationsRes = await fetchAllOrganizations(hostName, userPat);
    if ( allOrganizationsRes?.status !== HttpStatusCode.Ok) return allOrganizationsRes;

    let probotAppDetail = null;
    try {
        probotAppDetail = await fetchProbotAppDetailsByHostName(hostName);
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error(`Error while fetching probot app details for the  ${JSON.stringify(hostName)}: ${JSON.stringify(message)} : ${JSON.stringify(error.stack || error.message || error)}`);

        return {
            status: HttpStatusCode.InternalServerError,
            message: `Error while fetching app details for ${hostName} hostname`,
            data: [],
            error: message,
        };
    }

    try {
        const installedOrganizations = await fetchOrganizationDetails(hostName);
        const orgDetail = await mergeOrgStatus(allOrganizationsRes?.data, installedOrganizations, hostName, probotAppDetail?.probotapp?.slug);

        return {
            status: HttpStatusCode.Ok,
            data: orgDetail
        };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error(`Failed to fetch organization for the host ${JSON.stringify(hostName)}: ${JSON.stringify(message)} : ${JSON.stringify(error.stack || error.message || error)}`);

        return {
            status: HttpStatusCode.InternalServerError,
            message: `Error while fetching organizations for ${hostName} hostname`,
            data: [],
            error: message,
        };
    }
};

const getStatusByOrganizationIds = async (hostName, veracodeOrganizationId, veracodeUserId, organizationIds) => {
    let probotAppDetail = null;
    try {
        probotAppDetail = await fetchProbotAppDetailsByHostName(hostName);
    } catch (error) {
        logger.error(`Error while fetching probot app details for the  ${JSON.stringify(hostName)} : ${JSON.stringify(error.stack || error.message || error)}`);

        return {
            status: HttpStatusCode.InternalServerError,
            message: `Error while fetching app details for ${hostName} hostname`,
            data: [],
            error: error instanceof Error ? error.message : String(error),
        };
    }

    try {
        let installedOrganizations = await fetchOrganizationDetailsById(hostName, organizationIds, veracodeOrganizationId, veracodeUserId);
        installedOrganizations = installedOrganizations?.map((org) => ({
            hostName: hostName,
            name: org.name,
            appInstallationId: org.appInstallationId,
            organizationId: org.organizationId,
            installationUrl: `https://${hostName}/${hostName === appConfig().github_hostName ? 'apps' : 'github-apps'}/${probotAppDetail?.probotapp?.slug}/installations/new/permissions?target_id=${org.organizationId}`,
            status: org.appStatus,
            reason: org.reason
        }));

        return {
            status: HttpStatusCode.Ok,
            data: installedOrganizations
        };
    } catch (error) {
        logger.error(`Failed to fetch organization for the host ${JSON.stringify(hostName)} by ${JSON.stringify(organizationIds)} organizationIds: ${JSON.stringify(error.stack || error.message || error)}`);
        return {
            status: HttpStatusCode.InternalServerError,
            message: `Error while fetching organizations for ${hostName} hostname`,
            data: [],
            error: error instanceof Error ? error.message : String(error),
        };
    }
};

const configAppForHost = async (data) => {
    const hostData = {
        name: data.hostName,
        veracodeOrganizationId: data.veracodeOrganizationId,
        veracodeUserId: data.veracodeUserId,
        region: data.region,
        version: data.version,
        apiUrl: data.apiUrl
    };
   
    const hostResult = await addHostDetails(hostData);

    if (hostResult.status !== HttpStatusCode.Ok)
        return hostResult;
    data.hostId = hostResult?.data?.id;

    const probotResult = await addProbotAppDetails(data);
    if (probotResult.status !== HttpStatusCode.Ok) return probotResult;

    return {
        status: HttpStatusCode.Ok,
        message: `Probot app setup for ${data.hostName} completed successfully.`,
    };
};

const addHostDetails = async (data) => {
    return handleInsert(data, ["name", "region"], upsertHost, "host");
};

const addProbotAppDetails = async (data) => {
    return handleInsert(data, ["appId", "privateKey"], insertProbotAppDetails, "probot app");
};

const addScanDetails = async (data) => {
    try {
        const scanData = {
            scan_type: data.event_type,
            workflow_status: data.workflow_status,
            ...(data.workflow_dispatch_time && { workflow_dispatch_time: data.workflow_dispatch_time }),
            ...(data.workflow_completed_time && { workflow_completed_time: data.workflow_completed_time }),
            ...(data.repository?.name && { repository_name: data.repository.name }),
            ...(data.user_config?.ref && { branch: data.user_config.ref }),
            ...(data.repository?.owner && { organization_name: data.repository.owner }),
            ...(data.event_type?.includes('local-compilation') ? { is_custom_workflow: true } : { is_custom_workflow: false }),
            ...(data.sha && { sha: data.sha }),
            ...(data.user_config?.profile_name && { app_profile: data.user_config.profile_name }),
            ...(data.policy_name && { veracode_policy: data.policy_name }),
            ...(data.workflow_repo_run_id && { workflow_run_id: data.workflow_repo_run_id }),
            ...(data.check_run_id && { check_run_id: data.check_run_id }),
            ...(data.host && { host: data.host })
        };
        logger.info(`GitHub Lite Analytics - ${JSON.stringify(scanData)}`);
        return handleInsert(scanData, ["scan_type", "repository_name", "organization_name"], upsertScans, "Scans");
    } catch (error) {
        logger.error(`Error inside addScanDetails function, error - ${JSON.stringify(error)}`);
    }
};

const validateFields = (data, requiredFields) => {
    for (const field of requiredFields) {
        if (!data?.[field]) {
            return {
                status: 400,
                message: `Missing required parameter: ${field}`,
            };
        }
    }
    return null;
};

const handleInsert = async (data, requiredFields, insertFunction, entityName) => {
    const validationError = validateFields(data, requiredFields);
    if (validationError) return validationError;

    try {
        const result = await insertFunction(data);
        return {
            status: HttpStatusCode.Ok,
            data: result,
        };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error(`Failed to insert ${JSON.stringify(entityName)} details for ${JSON.stringify(message)} : ${JSON.stringify(error?.stack || error)}`);
        return {
            status: HttpStatusCode.InternalServerError,
            error: message,
        };
    }
};

async function getConfigByHost(hostName) {
    try {
        if (!hostName || typeof hostName !== 'string') {
            logger.error(`Invalid hostName provided: ${JSON.stringify(hostName)}`);
            return null;
        }

        //We only use cache for the cloud version. For events from GHES, we fetch the app details directly from the database
        if (hostName !== appConfig().github_hostName) {
            return await fetchProbotAppDetailsByHostName(hostName);
        }

        let config = probotConfigCache.get(hostName);
        if (config) {
            logger.debug(`Cache hit for host: ${hostName}`);
            return config;
        }

        logger.info(`Cache miss for host ${JSON.stringify(hostName)}, fetching from DB.`);
        config = await fetchProbotAppDetailsByHostName(hostName);
        if (!config) {
            logger.error(`No config found in DB for host: ${JSON.stringify(hostName)}`);
            return null;
        }
        if(config?.probotapp && config?.probotapp?.status === Status.Active)
            probotConfigCache.set(hostName, config);
        logger.debug(`Config for host ${JSON.stringify(hostName)} cached successfully`);

        return config;
    } catch (error) {
        logger.error(`Failed to get config for host: ${JSON.stringify(hostName)} :  ${JSON.stringify(error.stack || error.message || error)}`);
        return null;
    }
}

async function fetchAppDetailsByAuthCode(hostName, code, state, veracodeOrganizationId, veracodeUserId, region) {
    try {
        const encryptedSecretData = await fetchSecret(hostName, veracodeOrganizationId);
        const secretData = decryptSensitiveFields(encryptedSecretData);

        const probotConfigDetails = await fetchProbotAppDetailsByHostName(hostName);
        if (probotConfigDetails?.probotapp && probotConfigDetails?.probotapp?.status === Status.Active) {
            logger.info(`Probot app already exist for ${JSON.stringify(hostName)}.`);
            return {
                status: HttpStatusCode.Ok,
                message: `Probot app already exist for ${hostName}.`
            }
        }
        const response = await fetchAppDetails(hostName, code, secretData?.accessToken);
        if (response.status === HttpStatusCode.Created) {
            const data = response.data;
            const { id, slug, pem, webhook_secret, client_secret, name, host_name, permissions, events, owner: { login }} = data;
            const appDetails = { owner: login, appId: id, name, slug, privateKey: pem, webhookSecret: webhook_secret, clientSecret: client_secret, permissions, events, hostName: hostName,
                region,
                veracodeOrganizationId,
                veracodeUserId,
            }
            return await configAppForHost(appDetails);
        }
        return response;

    } catch (error) {
        logger.error(`Failed to fetch app details using auth code: ${JSON.stringify(error.stack || error.message || error)}`);
        return {
            status: HttpStatusCode.InternalServerError,
            error: error.message || `Unhandled error fetching app details`,
        };
    }
}

const updateOrganizationsCredentials = async (reqBody, veracodeOrganizationId, veracodeUserId) => {
    const { hostName, accessToken, veracodeApiId, veracodeApiKey, scaToken, region } = reqBody;
    let { organizations } = reqBody;

    try {
        if (veracodeApiId && veracodeApiKey) {
            const validateResponse = await validateVeracodeCredentials(hostName, veracodeApiId, veracodeApiKey, region);
            if (validateResponse.status !== 200)
                return validateResponse;
        }

        if (hostName !== appConfig().github_hostName) {
            organizations = await fetchOrganizationDetails(hostName);
        }

        if (!organizations?.length) {
            const message = hostName === appConfig().github_hostName
                ? `Organizations parameter is missing in the request object`
                : `No organizations found for host: ${hostName}`;

            logger.error(message);

            return {
                status: 404,
                message,
                data: []
            };
        }


        const veracodeSecrets = [];

        if (veracodeApiId && veracodeApiKey) {
            veracodeSecrets.push({ key: SecretConstant.veracodeApiKey, value: veracodeApiKey });
            veracodeSecrets.push({ key: SecretConstant.veracodeApiId, value: veracodeApiId });
        }

        if (scaToken) {
            veracodeSecrets.push({ key: SecretConstant.scaAgentToken, value: scaToken });
            veracodeSecrets.push({ key: SecretConstant.scaAgenUrl, value: getSrcclrUrl(region) });
        }

        const organizationResults = await Promise.allSettled(
            organizations.map(async (org) => {
                const {
                    name: orgName,
                    repoName = appConfig().defaultOrganisationRepositoryName,
                    token = accessToken
                } = org;

                // Step 1: Verify if the repository exists in the organization.
                // If it does not exist, create the Veracode workflow repository and update the repo ID in the database.
                // If it already exists, fetch the repo ID and update it in the database to ensure we have the correct one.
                const createRepoResponse = await createVeracodeRepo(hostName, token, orgName, repoName);
                if (!(createRepoResponse.status === HttpStatusCode.Created || createRepoResponse.status === HttpStatusCode.UnprocessableEntity))
                    return await prepareUpdateResponse(org, createRepoResponse.status, createRepoResponse.message, createRepoResponse.error, AppStatus.Failed, [], hostName);

                if (createRepoResponse.status === HttpStatusCode.Created) {
                    org.veracodeWorkflowRepoId = createRepoResponse?.data?.id;
                    importVeracodeRepo(hostName, token, orgName, repoName);
                } else if (createRepoResponse.status === HttpStatusCode.UnprocessableEntity) {
                    const repoDetail = await fetchRepoByName(hostName, token, orgName, repoName);
                    if (repoDetail.status === HttpStatusCode.Ok)
                        org.veracodeWorkflowRepoId = repoDetail?.data?.id;
                }

                // Step 2: Get Public Key
                const publicKeyResponse = await getPublicKey(hostName, token, orgName, repoName);

                if (publicKeyResponse.status !== 200 || !publicKeyResponse.data) {
                    return await prepareUpdateResponse(org, publicKeyResponse.status, publicKeyResponse.message, publicKeyResponse.error, AppStatus.Failed, [], hostName);
                }

                const { key_id, key: publicKey } = publicKeyResponse.data;

                const secretResults = await Promise.allSettled(
                    veracodeSecrets.map(async ({ key: name, value }) => {
                        try {
                            const encryptedValue = await encryptSecret(publicKey, value);

                            if (typeof encryptedValue !== 'string' || !encryptedValue.trim()) {
                                return {
                                    success: false,
                                    error: `Failed to encrypt secret "${name}" — invalid result`
                                };
                            }

                            const secretResponse = await createOrUpdateSecret(hostName, token, orgName, repoName, encryptedValue, key_id, name);
                            if (![HttpStatusCode.Created, HttpStatusCode.NoContent].includes(secretResponse.status)) {
                                return {
                                    name,
                                    status: secretResponse.status,
                                    success: false,
                                    errorMessage: secretResponse.message || `Failed to add secret "${name}"`
                                };
                            }

                            return {
                                name,
                                status: secretResponse.status,
                                success: true,
                                message: `Secret ${name} updated successfully`
                            };
                        } catch (err) {
                            return {
                                name,
                                status: 500,
                                success: false,
                                errorMessage: `Unexpected error updating ${name}: ${err.message}`
                            };
                        }
                    })
                );

                const formattedResults = secretResults.map(res =>
                    res.status === 'fulfilled' ? res.value : {
                        name: '',
                        status: 500,
                        success: false,
                        errorMessage: res.reason?.message || 'Unhandled error'
                    }
                );

                const hasFailure = formattedResults.some(res => !res.success);
                const statusCode = hasFailure ? 400 : 200;
                const message = hasFailure ? 'Some secrets failed to update' : null;
                const appStatus = hasFailure ? AppStatus.Failed : AppStatus.Installed;
                return await prepareUpdateResponse(org, statusCode, message, null, appStatus, formattedResults, hostName);
            })
        );

        // Extract resolved values from settled results
        const resolvedOrgs = organizationResults?.map(org =>
            org.status === 'fulfilled' ? org.value : {
                name: 'Unknown',
                status: 500,
                message: 'Unhandled organization processing error',
                secrets: []
            }
        );

        // Check for any failures (status NOT 200, 201, or 204)
        const isPartialFailure = resolvedOrgs.some(
            org => !(org.status === 200 || org.status === 201 || org.status === 204)
        );

        const overallStatus = isPartialFailure ? 400 : 200;
        const overallMessage = isPartialFailure
            ? 'Update process failed for some of the organizations'
            : 'Update process completed successfully';

        return {
            status: overallStatus,
            message: overallMessage,
            data: resolvedOrgs
        };

    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error(`Error retrieving hosts for Veracode Organization ID: ${JSON.stringify(hostName)} — ${JSON.stringify(message)} : ${JSON.stringify(error.stack || error.message || error)}`);

        return {
            status: HttpStatusCode.InternalServerError,
            message: 'Unexpected error occurred. Failed to retrieve host details',
            error: message,
            data: []
        };
    }
};

const executeScheduledSecretsRemoval = async () => {

    try {
        let result = await removeSecretsByUpdatedDate(appConfig().removalTime);
        if (result.success) {
            logger.info(`Scheduled secrets removal job completed successfully. Deleted count: ${result.deletedCount}`);
        }
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error(`Error in scheduled secrets removal job: ${message}`);
    }
};

const fetchAllUserOrganizations = async (hostName, userPat, veracodeOrganizationId, veracodeUserId) => {
    let page = 1;
    const limit = 100; // Max limit of the api to fetch organizations per page
    let allOrganizations = [];
    let hasNextPage = true;

    logger.info(`Starting to fetch user organizations for hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);

    const response = {
        status: HttpStatusCode.Ok,
        data: []
    }

    while (hasNextPage) {
        const apiRes = await fetchUserOrganizationsMembership(hostName, userPat, page, limit, veracodeOrganizationId, veracodeUserId);
        if (apiRes.status !== HttpStatusCode.Ok) return apiRes;

        allOrganizations = allOrganizations.concat(apiRes?.data);

        if (apiRes?.hasNextPage) page++;
        else hasNextPage = false;
    }
    response.data = allOrganizations
    logger.info(`Fetched ${JSON.stringify(allOrganizations?.length)} organizations for hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}.`);
    return response;
}

const checkAndInstallOrgApps = async (hostName, userPat, veracodeOrganizationId, veracodeUserId, appSlug, organizations) => {
   try {
        logger.info(`${JSON.stringify(organizations.length)} organizations not yet installed for hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);

        if (organizations.length === 0) {
            return {
                installed: [],
                notInstalled: [],
                failed: []
            };
        }

        const orgWithInstallations = await fetchOrgAppInstallations(hostName, organizations, userPat, veracodeOrganizationId, veracodeUserId, appSlug);
        const organizationIds = orgWithInstallations.installed.map(org => org.organizationId);
        const organizationsFromDb = await fetchOrganizationsByAppStatusAndOrgIds(hostName, veracodeOrganizationId, veracodeUserId, AppStatus.notInstalled, organizationIds);
        const installedOrgsWithDb = orgWithInstallations.installed.map(org => {
            const dbOrg = organizationsFromDb.find(dbOrg => String(dbOrg.organizationId) === String(org.organizationId));
            return dbOrg ? { ...org, installationId: dbOrg.installationId } : org;
        });
        if (installedOrgsWithDb.length > 0)
            await upsertBulkOrganizations(installedOrgsWithDb, hostName, veracodeOrganizationId, veracodeUserId);

        return orgWithInstallations;
    } catch (error) {
        logger.error(`Error while checking and installing app for organizations on ${JSON.stringify(hostName)} for veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}: ${JSON.stringify(error.message)}`);
        throw error;
    }
};

const fetchGithubOrganizations = async (hostName, userPat, veracodeOrganizationId, veracodeUserId, organizationType) => {
    try {
        if (organizationType === 'installed') {
            const organizationsFromDb = await fetchAllOrganizationsFromDB(hostName, veracodeOrganizationId, veracodeUserId);
            const linkedOrganizations = organizationsFromDb
                .filter(org => org.appStatus === AppStatus.Installed && org.linkStatus === LinkStatus.Linked)
                .map(org => buildOrgInstallationResponse(org, hostName, ''));

            return {
                status: HttpStatusCode.Ok,
                data: {
                    allOrganizations:[],
                    linked: linkedOrganizations,
                    notLinked: []
                },
                message: `Successfully retrieved installed organizations for ${hostName} hostname`,
            };
        }

        const allOrganizationsRes = await fetchAllUserOrganizations(hostName, userPat, veracodeOrganizationId, veracodeUserId);

        if ( allOrganizationsRes?.status !== HttpStatusCode.Ok) return allOrganizationsRes;

        const organizations = allOrganizationsRes?.data.filter(item => item.role === "admin").map(item => item.organization);
        logger.info(`Found ${JSON.stringify(organizations.length)} organizations for hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);
        const organizationIds = organizations.map(item => item.id);
        const installedOrganizationsFromDb = await fetchOrganizationsByAppStatusAndOrgIds(hostName, veracodeOrganizationId, veracodeUserId, AppStatus.Installed, organizationIds);
        const installedOrgNames = new Set(installedOrganizationsFromDb.map(org => org.organizationId));
        const notInstalledOrganizations = organizations.filter(org => !installedOrgNames.has(String(org.id)));
        const probotAppDetail = await fetchProbotAppDetailsByHostName(hostName);
        const appSlug = probotAppDetail?.probotapp?.slug;
        const orgWithInstallations = await checkAndInstallOrgApps(hostName, userPat, veracodeOrganizationId, veracodeUserId, appSlug, notInstalledOrganizations);
        const allInstalledOrganizations = [...installedOrganizationsFromDb, ...orgWithInstallations.installed];
        const linkedOrganizations = installedOrganizationsFromDb
            .filter(org => org.appStatus === AppStatus.Installed && org.linkStatus === LinkStatus.Linked)
            .map(org => buildOrgInstallationResponse(org, hostName, appSlug));

        const notLinkedOrganizations = [...installedOrganizationsFromDb
            .filter(org => org.linkStatus === LinkStatus.NotLinked),
            ...orgWithInstallations.installed]
            .map(org => buildOrgInstallationResponse(org, hostName, appSlug));
        const allOrganizations = mergeOrgStatus(organizations, allInstalledOrganizations, hostName, appSlug);

        return {
            status: HttpStatusCode.Ok,
            data: {
                allOrganizations,
                linked: linkedOrganizations,
                notLinked: notLinkedOrganizations
            },
            message: `Successfully retrieved organizations for ${hostName} hostname`,
        };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error(`Failed to list organization for hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}: ${JSON.stringify(message)} : ${JSON.stringify(error.stack || error.message || error)}`);

        return {
            status: HttpStatusCode.InternalServerError,
            message: `Error while fetching organizations for ${hostName} hostname`,
            data: { 
                allOrganizations:[],
                linked: [],
                notLinked: []
            },
            error: message,
        };
    }
};

const uninstallOrganizations = async (hostName, organizations, token, veracodeOrganizationId, veracodeUserId) => {
    logger.info(`[uninstallOrganizations] Processing uninstallation started for hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}, organizationCount: ${JSON.stringify(organizations?.length || 0)}`);
    try {
        if (!organizations || !Array.isArray(organizations) || organizations.length === 0) {
            logger.error(`[uninstallOrganizations] No organizations provided for deletion, hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);
            return {
                status: HttpStatusCode.BadRequest,
                message: `No organizations provided for uninstall`
            };
        }

        if (!token) {
            logger.error(`[uninstallOrganizations] Token is missing for hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);
            return {
                status: HttpStatusCode.Unauthorized,
                message: `Token is required for uninstallation`
            };
        }

        logger.info(`[uninstallOrganizations] Fetching JWT token for hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);
        const { jwtToken, error } = await getJwtTokenAndConfig(hostName);

        if (error) {
            logger.error(`[uninstallOrganizations] Failed to get JWT token for hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}: ${JSON.stringify(error.message)}`);
            return error;
        }

        logger.info(`[uninstallOrganizations] Starting to delete app installations for ${JSON.stringify(organizations.length)} organization(s), hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);

        deleteOrganizationRepositories(hostName, token, organizations, veracodeOrganizationId, veracodeUserId, appConfig().defaultOrganisationRepositoryName);

        const uninstallResults = await Promise.allSettled(
            organizations.map(async (org) => {
                try {
                    const uninstallResponse = await uninstallApp(hostName, jwtToken, org.appInstallationId, veracodeOrganizationId, veracodeUserId);

                    if (uninstallResponse.status === HttpStatusCode.Ok) {
                        logger.info(`[uninstallOrganizations] Successfully uninstalled app for organization ${JSON.stringify(org.name)}, hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);
                        return org;
                    } else {
                        logger.error(`[uninstallOrganizations] Failed to uninstall app for organization ${JSON.stringify(org.name)}: ${JSON.stringify(uninstallResponse.message)}, hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);
                        return {
                            ...org,
                            error: uninstallResponse.message
                        };
                    }
                } catch (err) {
                    logger.error(`[uninstallOrganizations] Error uninstalling app for organization ${JSON.stringify(org.name)}: ${JSON.stringify(err.message)}, hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);
                    return {
                        ...org,
                        error: err instanceof Error ? err.message : String(err)
                    };
                }
            })
        );

        const uninstalledOrganizations = [];
        const failedOrganizations = [];

        uninstallResults.forEach((result, index) => {
            if (result.status === 'fulfilled') {
                const value = result.value;
                if (value.error) {
                    failedOrganizations.push(value);
                } else {
                    uninstalledOrganizations.push(value);
                }
            } else {
                const org = organizations[index];
                logger.error(`[uninstallOrganizations] Failed to uninstall app for organization ${JSON.stringify(org.name)}: ${JSON.stringify(result.reason?.message || 'Unknown error')}, hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);
                failedOrganizations.push(org);
            }
        });

        const successCount = uninstalledOrganizations.length;
        const failureCount = failedOrganizations.length;

        logger.info(`[uninstallOrganizations] App uninstallation completed. Success: ${JSON.stringify(successCount)}, Failed: ${JSON.stringify(failureCount)}, hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);

        return {
            status: HttpStatusCode.Ok,
            message: `Successfully uninstalled app for ${successCount} organization(s)${failureCount > 0 ? ` with ${failureCount} failure(s)` : ''}`,
            data: {
                successCount,
                failureCount,
                uninstalledOrganizations,
                failedOrganizations
            }
        };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error(`[uninstallOrganizations] Error while uninstalling organizations for hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}: ${JSON.stringify(message)} : ${JSON.stringify(error.stack || error.message || error)}`);
        return {
            status: HttpStatusCode.InternalServerError,
            message: `Error while uninstalling organizations`,
            data: {
                successCount: 0,
                failureCount: organizations.length,
                uninstalledOrganizations: [],
                failedOrganizations: organizations,
            }
        };
    }
}


const uninstallOrganizationEvent = async (organizationData) => {
    const {name: organizationName, organizationId, hostName} = organizationData;
    logger.info(`Processing uninstallation for organizationId: ${JSON.stringify(organizationId)}, organizationName: ${JSON.stringify(organizationName)}, hostName: ${JSON.stringify(hostName)}`);
    try {
        const result = await upsertOrganization(organizationData);
        const {installationId, veracodeOrganizationId, veracodeUserId} = result;

        const scmProvider = hostName === appConfig().github_hostName ? ScmProvider.githubCloud : ScmProvider.githubGhes;
        await syncUninstallationManager(organizationName, organizationId, installationId, veracodeOrganizationId, veracodeUserId, scmProvider);

        logger.info(`Successfully updated organization status to NotInstalled for organizationId: ${JSON.stringify(organizationId)}, organizationName: ${JSON.stringify(organizationName)}, hostName: ${JSON.stringify(hostName)}, installationId: ${JSON.stringify(installationId)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);
        return {
            status: HttpStatusCode.Ok,
            message: `Organization ${organizationName} uninstalled successfully`
        };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error(`Error while uninstalling organization for organizationId: ${JSON.stringify(organizationId)}, organizationName: ${JSON.stringify(organizationName)}, hostName: ${JSON.stringify(hostName)}: ${JSON.stringify(message)} : ${JSON.stringify(error.stack || error.message || error)}`);
        return {
            status: HttpStatusCode.InternalServerError,
            message: `Error while uninstalling organization ${organizationName}`,
            error: message
        };
    }
};

async function executeManualScan({ hostName, organizationId, installationId, repositoryName, repositoryId, repoFullPath, headers = {} }) {
    const response = {
        status: HttpStatusCode.Ok,
        message: "",
        data: null,
        error: null,
    };

    logger.info(`Manual scan trigger started: ${JSON.stringify({
        hostName: hostName || "missing",
        organizationId: organizationId || "missing",
        installationId: installationId || "missing",
        repositoryName: repositoryName || "missing",
        repositoryId: repositoryId || "missing",
        repoFullPath: repoFullPath || "missing",
    })}`);

    const validationError = validateManualScanInput({
        hostName,
        organizationId,
        installationId,
        repositoryName,
        repoFullPath,
    });

    if (validationError) {
        logger.error(`Manual scan validation failed: ${JSON.stringify(validationError)}`);

        response.status = HttpStatusCode.BadRequest;
        response.message = validationError;
        return response;
    }

    try {
        // Step 1: Fetch organization details from DB using hostName, organizationId, and installationId.
        const organization = await fetchOrganizationDetailById(hostName, organizationId, installationId);
        if (!organization) {
            logger.error(`Organization not found for manual scan. hostName: ${JSON.stringify(hostName)}, organizationId: ${JSON.stringify(organizationId)}, installationId: ${JSON.stringify(installationId)}`);
            response.status = HttpStatusCode.NotFound;
            response.message = "Organization not found for manual scan trigger.";
            return response;
        }

        // Step 2: Fetch appInstallationId of the organization.
        const appInstallationId = organization.appInstallationId;
        if (!appInstallationId) {
            logger.error(`appInstallationId is missing for organizationId: ${JSON.stringify(organizationId)}, hostName: ${JSON.stringify(hostName)}`);

            response.status = HttpStatusCode.BadRequest;
            response.message = "App installation ID is missing for the organization.";
            return response;
        }

        logger.info(`Fetching Probot instance for Octokit creation. Params: `);

        const probotResponse = await getProbotInstance(hostName);

        if (!probotResponse || !probotResponse.data) {
            const errorMessage = `Failed to get Probot instance. Params: ${JSON.stringify({
                probotStatus: probotResponse?.status,
                probotMessage: probotResponse?.message,
                probotError: probotResponse?.error,
            })}`;

            logger.error(errorMessage);
            throw new Error(errorMessage);
        }

        const probot = probotResponse.data;

        logger.info(`Probot instance fetched successfully. Creating Octokit instance. Params:`);
        
        // Step 3: Create octokit object based on the probot app and appInstallationId
        const octokit = await getInstallationOctokitByAppInstallationId(
            hostName,
            appInstallationId,
            probot
        );

        logger.info(`Installation authenticated plain Octokit created. appInstallationId: ${JSON.stringify(appInstallationId)}, hostName: ${JSON.stringify(hostName)}`);

        const repositoryDetails = await getRepoDetails(
            octokit,
            organization.name,
            repositoryName
        );
        
        if (!repositoryDetails?.data) {
            logger.error(`Repository not found. repositoryName: ${JSON.stringify(repositoryName)}, organizationName: ${JSON.stringify(organization.name)}`);

            response.status = HttpStatusCode.NotFound;
            response.message = "Repository not found for manual scan trigger or some error while fetching repos.";
            return response;
        }

        const repository = repositoryDetails.data;
        logger.info(`Repository details fetched successfully. repository: ${JSON.stringify(repository.full_name)}, defaultBranch: ${JSON.stringify(repository.default_branch)}`);

        // Step 5: Stop scan execution if repository is archived.
        if (repository.archived) {
            logger.error(`Manual scan cannot be triggered because repository is archived: ${JSON.stringify(repository.full_name)}`);

            response.status = HttpStatusCode.BadRequest;
            response.message = "Manual scan cannot be triggered because repository is archived.";
            return response;
        }

        // Step 6: Validate repositoryId if it is provided.
        if (repositoryId && Number(repository.id) !== Number(repositoryId)) {
            logger.error(`Repository ID mismatch. Request repositoryId: ${JSON.stringify(repositoryId)}, GitHub repositoryId: ${JSON.stringify(repository.id)}`);

            response.status = HttpStatusCode.BadRequest;
            response.message = "Repository ID mismatch.";
            response.error = {
                requestedRepositoryId: repositoryId,
                actualRepositoryId: repository.id,
            };
            return response;
        }

        // Step 7: Read Veracode config file to resolve the analysis branch.
        const default_branch = repository.default_branch;
        let analysisBranch = default_branch;
        const veracodeWorkflowRepoName = appConfig().defaultOrganisationRepositoryName;
        let veracodeConfig = null;

        veracodeConfig = await readVeracodeConfigFile(octokit, null, organization.name, repositoryName, veracodeWorkflowRepoName, default_branch, hostName);
        logger.info(`Veracode config file read successfully for repository: ${JSON.stringify(repository.full_name)}`);
        if (veracodeConfig?.veracode_static_scan?.analysis_branch)
            analysisBranch = veracodeConfig?.veracode_static_scan.analysis_branch;

        // Step 8: Resolve analysis branch from Veracode config or fallback to default branch.
        analysisBranch = analysisBranch === 'default_branch' ? default_branch : analysisBranch;
        const commitSha = await getLatestCommitShaByBranch(octokit, organization.name, repositoryName, analysisBranch);
        if (!commitSha) {
            logger.error(`Latest commit SHA not found. repository: ${JSON.stringify(repository.full_name)}, branch: ${JSON.stringify(analysisBranch)}`);

            response.status = HttpStatusCode.NotFound;
            response.message = `Latest commit SHA not found for branch: ${analysisBranch}`;
            return response;
        }

        const payload = buildManualPushPayload({ repository, organization, appInstallationId, analysisBranch, commitSha });
        logger.info(`Synthetic push payload created for manual scan. repository: ${payload.repository.full_name}, ref: ${payload.ref}`);

        const eventHeaders = buildManualPushHeaders({ originalHeaders: headers, hostName });
        // Step 9: Load event handler and trigger push event through Probot.
        const appContext = { installationId, appInstallationId, triggeredBy: TriggerBy.SCHEDULE };
        await triggerManualPushEvent(probot, eventHeaders, payload, appContext);

        logger.info(`Manual scan request processed successfully. repository: ${payload.repository.full_name}, hostName: ${hostName}`);
        response.status = HttpStatusCode.Ok;
        response.message = "Scan executed successfully.";
        response.data = {
            hostName,
            organizationName: organization.name,
            repositoryName: repositoryName,
            repositoryFullName: payload.repository.full_name,
            branch: analysisBranch,
            commitSha,
            deliveryId: eventHeaders["x-github-delivery"],
        };

        return response;
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const errorStack = error instanceof Error ? error.stack : undefined;

        logger.error(`Manual scan execution failed. Error: ${errorMessage}`, errorStack);

        response.status = error?.status || HttpStatusCode.InternalServerError;
        response.message = "Manual scan execution failed.";
        response.error = errorMessage;

        return response;
    }
}

async function getProbotInstance(host) {
    const response = {
        status: HttpStatusCode.Ok,
        message: "",
        data: null,
        error: null,
    };

    try {
        if (!host) {
            logger.error("GitHub host is missing while creating Probot instance.");

            response.status = HttpStatusCode.BadRequest;
            response.message = "GitHub host is required to create Probot instance.";
            return response;
        }

        logger.info(`Creating Probot instance for host: ${JSON.stringify(host)}`);

        const probotConfig = await getConfigByHost(host);

        if (!probotConfig) {
            logger.error(`No Probot configuration found for host: ${JSON.stringify(host)}`);

            response.status = HttpStatusCode.NotFound;
            response.message = `Unknown GitHub host: ${host}`;
            return response;
        }

        if (!probotConfig.probotapp) {
            logger.error(`Probot app configuration is missing for host: ${JSON.stringify(host)}`);

            response.status = HttpStatusCode.NotFound;
            response.message = `Probot app configuration not found for host: ${host}`;
            return response;
        }

        logger.info(`Probot configuration found for host: ${JSON.stringify(host)}`);

        decryptSensitiveFields(probotConfig.probotapp);

        const {
            appId,
            privateKey,
            webhookSecret,
            slug,
            name,
        } = probotConfig.probotapp;

        const missingFields = [];

        if (!appId) missingFields.push("appId");
        if (!privateKey) missingFields.push("privateKey");
        if (!webhookSecret) missingFields.push("webhookSecret");

        if (missingFields.length > 0) {
            logger.error(`Missing required Probot config fields for host ${JSON.stringify(host)}: ${JSON.stringify(missingFields.join(", "))}`);

            response.status = HttpStatusCode.InternalServerError;
            response.message = `Invalid Probot configuration for host: ${host}`;
            response.error = {
                missingFields,
            };
            return response;
        }

        const probotOptions = {
            appId,
            privateKey,
            secret: webhookSecret,
        };

        if (host !== appConfig().github_hostName) {
            probotOptions.baseUrl = `https://${host}/api/v3`;
            probotOptions.host = host;
            probotOptions.port = 443;

            logger.info(`Configured Probot for GHES host: ${JSON.stringify(host)}`);
        } else {
            logger.info(`Configured Probot for GitHub Cloud host: ${JSON.stringify(host)}`);
        }

        const probot = createProbot(probotOptions);

        logger.info(`Probot instance created successfully for host: ${JSON.stringify(host)}, app: ${JSON.stringify(name || slug || appId)}`);

        response.status = HttpStatusCode.Ok;
        response.message = "Probot instance created successfully.";
        response.data = probot;

        return response;

    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const errorStack = error instanceof Error ? error.stack : undefined;

        logger.error(
            `Failed to create Probot instance for host ${host}: ${errorMessage}`,
            errorStack
        );

        response.status = HttpStatusCode.InternalServerError;
        response.message = "Failed to create Probot instance.";
        response.error = errorMessage;

        return response;
    }
}

async function insertScanAuditDetails(payload, eventName, installationId) {
    const repository = payload?.repository;
    const repositoryOwner = repository?.owner;
    const organization = payload?.organization;
    
    const scanAuditData = removeNullAndUndefined({
        scanType: eventName,

        hostName:
            getHostNameFromUrl(repository?.html_url) ||
            getHostNameFromUrl(repository?.url) ||
            "github.com",

        installationId: installationId,

        organization:
            organization?.login ||
            repositoryOwner?.login ||
            repositoryOwner?.name ||
            repository?.organization ||
            null,

        organizationId:
            organization?.id
                ? String(organization.id)
                : repositoryOwner?.id
                    ? String(repositoryOwner.id)
                    : null,

        repositoryName: repository?.name || null,

        repositoryId: repository?.id
            ? String(repository.id)
            : null,

        branch: payload?.ref || null,

        commitSha:
            payload?.after ||
            payload?.head_commit?.id ||
            null,

        workflowDispatchTime: toNullableDate(
            payload?.head_commit?.timestamp
        ),

        workflowTriggerType: TriggerBy.GITHUB,
        workflowStatus: 'in_progress',
        workflowConclusion: 'pending'
    });

    logger.info(`Prepared scan audit data from push payload: ${JSON.stringify(scanAuditData)}`);

    return insertScanAudit(scanAuditData);
}

async function updateScanAuditDetails({sha, workflow_repo_run_id, check_run_id, workflow_conclusion, workflow_status, workflow_completed_time}, eventName) {
    const scanAuditData = removeNullAndUndefined({
        scanType: eventName,
        commitSha:sha,
        workflowCompletedTime: toNullableDate(workflow_completed_time),
        workflowRunId: workflow_repo_run_id,
        checkRunId: check_run_id,
        workflowStatus: workflow_status,
        workflowConclusion: workflow_conclusion,
    });

    logger.info(`Prepared scan audit update data from workflow payload: ${JSON.stringify(scanAuditData)}`);

    return updateScanAudit(scanAuditData);
}

async function updateScanStatus(params) {
    const logContext = getUpdateScanStatusLogContext(params);
    try {
        const { sha, repositoryId, hostName, organizationId, repositoryName, organizationName, installationId } = params;
        logger.info(`updateScanStatus started with params: ${JSON.stringify(logContext)}`);

        if (!sha || !hostName || !organizationId || !organizationName) {
            logger.warn(`Invalid params for updateScanStatus: ${JSON.stringify(logContext)}`);
            return;
        }

        logger.info(`Checking if all scans are completed params: ${JSON.stringify(logContext)}`);

        // Get all scans for the given SHA
        const allScansForSha = await getScansForSha(sha, hostName, organizationName, repositoryName);

        if (!allScansForSha || allScansForSha.length === 0) {
            logger.info(`No scans found for params: ${JSON.stringify(logContext)}`);
            return;
        }

        // Check if all scans are completed (workflow_status is not 'InProgress')
        const allScansCompleted = allScansForSha.every(scan => scan.workflowStatus === 'completed');

        if (allScansCompleted) {
            logger.info(`All scans completed. Preparing to update scan status for params: ${JSON.stringify(logContext)}`);
            await updateScanStatusToScheduledService(organizationId, installationId, "SUCCESS", repositoryId, repositoryName);
        } else {
            const pendingScans = allScansForSha.filter(
                (scan) => scan.workflowStatus === 'in_progress'
            );
            logger.info(
                `Not all scans are completed for params: ${JSON.stringify({
                    ...logContext,
                    pendingScans: pendingScans.map((scan) => ({
                        scanType: scan.scanType,
                        workflowStatus: scan.workflowStatus,
                    })),
                })}`
            );
        }
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const errorStack = error instanceof Error ? error.stack : undefined;

        logger.error(
            `Error in updateScanStatus for params: ${JSON.stringify({
                ...logContext,
                error: errorMessage,
            })}`,
            errorStack
        );
    }
}


async function updateScanAuditAndScheduledScanStatus(payload, eventName) {
    try {
        logger.info(`Updating scan audit details for scheduled scan service with params: ${JSON.stringify(payload)}`);

        const scanAuditData = await updateScanAuditDetails(payload, eventName);
        
        if (!scanAuditData) return;

        logger.info(
            `Scan audit details updated successfully for scheduled scan service with params: ${JSON.stringify({
                ...payload,
                scanAuditId: scanAuditData?.id,
                workflowStatus: scanAuditData?.workflowStatus,
            })}`
        );

        const updateScanStatusPayload = removeNullAndUndefined({
            sha: scanAuditData?.commitSha,
            repositoryId: scanAuditData?.repositoryId,
            repositoryName: scanAuditData?.repositoryName,
            hostName: scanAuditData?.hostName,
            organizationId: scanAuditData?.organizationId,
            organizationName: scanAuditData?.organization,
            installationId: scanAuditData?.installationId
        });

        logger.info(`Calling scheduled scan service updateScanStatus with params: ${JSON.stringify(updateScanStatusPayload)}`);

        await updateScanStatus(updateScanStatusPayload);

        logger.info(`Scheduled scan service updateScanStatus completed successfully with params: ${JSON.stringify(updateScanStatusPayload)}`);

        return scanAuditData;
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const errorStack = error instanceof Error ? error.stack : undefined;

        logger.debug(
            `Ignoring scheduled scan status update as workflow event is not related to scheduled scan service. Params: ${JSON.stringify({
                error: errorMessage,
            })}`,
            errorStack
        );
    }
}

function getUpdateScanStatusLogContext(params = {}) {
    return {
        sha: params.sha || "missing",
        repositoryId: params.repositoryId || "missing",
        hostName: params.hostName || "missing",
        organizationId: params.organizationId || "missing",
        organizationName: params.organizationName || "missing",
    };
}

const fetchAllRepositories = async (organizationId, existingRepositories) => {
    const response = {
        status: HttpStatusCode.Ok,
        message: "",
        data: [],
        error: null,
    };
    try {
        const organization = await fetchOrganizationByOrgId(organizationId);
        if (!organization) {
            logger.error(`No organization found for organizationId: ${JSON.stringify(organizationId)}`);
            response.status = HttpStatusCode.NotFound;
            response.message = `No organization found for this organizationId: ${organizationId}`;
            return response;
        }

        const octokit = await getInstallationOctokitByAppInstallationId(
            organization.host.name,
            organization.appInstallationId
        );

        logger.info(`Installation authenticated plain Octokit created. appInstallationId: ${JSON.stringify(organization.appInstallationId)}, hostName: ${JSON.stringify(organization.host.name)}`);

        const repositories = await getAllOrgRepos(octokit, organization.name);

        if (!repositories || repositories.length === 0) {
            logger.error(`Repositories not found for organizationName: ${JSON.stringify(organization.name)}, organizationId: ${JSON.stringify(organizationId)}, hostName: ${JSON.stringify(organization.host.name)}`);
            response.status = HttpStatusCode.NotFound;
            response.message = `Repositories not found for organizationName: ${organization.name}.`;
            return response;
        }

        const existingRepositoryIds = new Set(
            existingRepositories.map((id) => String(id))
        );

        const filteredRepositories = repositories
            .filter((repo) => {
                const repoId = String(repo.id);
                const repoName = repo.name?.toLowerCase()?.trim();

                return (
                    !existingRepositoryIds.has(repoId) &&
                    repoName !== "veracode"
                );
            })
            .map((repo) => ({
                scmNamespace: organization.name,
                installationId: organization.installationId,
                repoFullPath: repo.html_url,
                isActive: !repo.disabled,
                projectID: organizationId,
                repoID: repo.id,
                name: repo.name,
            }));
        logger.info(`Successfully fetched filtered ${JSON.stringify(filteredRepositories.length)} repositories for organizationId: ${JSON.stringify(organizationId)}, organizationName: ${JSON.stringify(organization.name)}`);
        response.data = filteredRepositories;
        response.message = `Successfully fetched repositories for organizationId: ${organizationId}, organizationName: ${organization.name}`;
        return response;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(`Could not fetch repositories for organizationId: ${JSON.stringify(organizationId)} : ${JSON.stringify(message)} : ${JSON.stringify(error.stack || error.message || error)}`);
        response.status = HttpStatusCode.InternalServerError;
        response.message = `Could not fetch repositories for organizationId: ${organizationId}`;
        response.error = message;
        return response;
    }
};

async function getInstallationOctokitByAppInstallationId(hostName, appInstallationId, probot) {
    const logContext = {
        hostName: hostName || "missing",
        appInstallationId: appInstallationId || "missing",
        octokitType: "plain",
    };

    try {
        logger.info(`Started creating plain Octokit instance. Params: ${JSON.stringify(logContext)}`);

        if (!hostName) {
            const errorMessage = `hostName is missing while creating plain Octokit instance. Params: ${JSON.stringify(logContext)}`;
            logger.error(errorMessage);
            throw new Error(errorMessage);
        }

        if (!appInstallationId) {
            const errorMessage = `appInstallationId is missing while creating plain Octokit instance. Params: ${JSON.stringify(logContext)}`;
            logger.error(errorMessage);
            throw new Error(errorMessage);
        }

        const parsedInstallationId = Number(appInstallationId);

        if (!Number.isFinite(parsedInstallationId)) {
            const errorMessage = `Invalid appInstallationId while creating plain Octokit instance. Params: ${JSON.stringify(logContext)}`;
            logger.error(errorMessage);
            throw new Error(errorMessage);
        }

        if (!probot) {
            logger.info(`Fetching Probot instance for plain Octokit creation. Params: ${JSON.stringify(logContext)}`);

            const probotResponse = await getProbotInstance(hostName);

            if (!probotResponse || !probotResponse.data) {
                const errorMessage = `Failed to get Probot instance for plain Octokit creation. Params: ${JSON.stringify({
                    ...logContext,
                    probotStatus: probotResponse?.status,
                    probotMessage: probotResponse?.message,
                    probotError: probotResponse?.error,
                })}`;

                logger.error(errorMessage);
                throw new Error(errorMessage);
            }

            probot = probotResponse.data;

            logger.info(`Probot instance fetched successfully for plain Octokit creation. Params: ${JSON.stringify(logContext)}`);
        }

        const probotOctokit = await probot.auth(parsedInstallationId);

        if (!probotOctokit || typeof probotOctokit.request !== "function") {
            const errorMessage = `Invalid Probot Octokit instance. rest property is missing. Params: ${JSON.stringify(logContext)}`;
            logger.error(errorMessage);
            throw new Error(errorMessage);
        }

        logger.info(`Plain Octokit instance created successfully. Params: ${JSON.stringify(logContext)}`);

        return probotOctokit;
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const errorStack = error instanceof Error ? error.stack : undefined;

        logger.error(
            `Error while creating plain Octokit instance. Params: ${JSON.stringify({
                ...logContext,
                error: errorMessage,
            })}`,
            errorStack
        );

        throw error;
    }
}

const deleteOrganizationRepositories = async (hostName, token, organizations, veracodeOrganizationId, veracodeUserId, repoName) => {
    logger.info(`[deleteOrganizationRepositories] Starting deletion of repositories for hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}, repositoryCount: ${JSON.stringify(organizations?.length || 0)}`);

    try {
        logger.info(`[deleteOrganizationRepositories] Starting to delete ${JSON.stringify(repoName)} repositories for ${JSON.stringify(organizations.length)} organization(s), hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);

        const deleteResults = await Promise.allSettled(
            organizations.map(async (org) => {
                try {
                    const deleteResponse = await deleteRepository(hostName, token, org.name, repoName, veracodeOrganizationId, veracodeUserId);

                    if (deleteResponse.status === HttpStatusCode.Ok) {
                        logger.info(`[deleteOrganizationRepositories] Successfully deleted repository ${JSON.stringify(repoName)} for organization ${JSON.stringify(org.name)}, hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);
                        return org;
                    } else {
                        logger.error(`[deleteOrganizationRepositories] Failed to delete repository ${JSON.stringify(repoName)} for organization ${JSON.stringify(org.name)}: ${JSON.stringify(deleteResponse.message)}, hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);
                        return {
                            ...org,
                            error: deleteResponse.message
                        };
                    }
                } catch (err) {
                    logger.error(`[deleteOrganizationRepositories] Error deleting repository ${JSON.stringify(repoName)} for organization ${JSON.stringify(org.name)}: ${JSON.stringify(err.message)}, hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);
                    return {
                        ...org,
                        error: err instanceof Error ? err.message : String(err)
                    };
                }
            })
        );

        const deletedRepositories = [];
        const failedRepositories = [];

        deleteResults.forEach((result, index) => {
            if (result.status === 'fulfilled') {
                const value = result.value;
                if (value.error) {
                    failedRepositories.push(value);
                } else {
                    deletedRepositories.push(value);
                }
            } else {
                const org = organizations[index];
                logger.error(`[deleteOrganizationRepositories] Failed to delete repository ${JSON.stringify(repoName)} for organization ${JSON.stringify(org.name)}: ${JSON.stringify(result.reason?.message || 'Unknown error')}, hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);
                failedRepositories.push(org);
            }
        });

        const successCount = deletedRepositories.length;
        const failureCount = failedRepositories.length;

        logger.info(`[deleteOrganizationRepositories] Repository deletion completed. Success: ${JSON.stringify(successCount)}, Failed: ${JSON.stringify(failureCount)}, hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);

        return {
            status: HttpStatusCode.Ok,
            message: `Successfully deleted ${successCount} repository(ies)${failureCount > 0 ? ` with ${failureCount} failure(s)` : ''}`,
            data: {
                successCount,
                failureCount,
                deletedRepositories,
                failedRepositories
            }
        };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error(`[deleteOrganizationRepositories] Error while deleting repositories for hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}: ${JSON.stringify(message)} : ${JSON.stringify(error.stack || error.message || error)}`);
        return {
            status: HttpStatusCode.InternalServerError,
            message: `Error while deleting repositories`,
            data: {
                successCount: 0,
                failureCount: organizations.length,
                deletedRepositories: [],
                failedRepositories: organizations,
            }
        };
    }
};

const linkMarketplaceOrganizations = async (organizations, veracodeOrganizationId, veracodeUserId, hostName) => {
    logger.info(`[linkMarketplaceOrganizations] Service called. organizations: ${JSON.stringify(organizations)}, veracodeOrgId: ${JSON.stringify(veracodeOrganizationId)}, hostName: ${JSON.stringify(hostName)}`);

    try {
        // Validate required fields
        if (!organizations || !Array.isArray(organizations) || organizations.length === 0) {
            logger.error(`[linkMarketplaceOrganizations] Invalid request. organizations must be a non-empty array, veracodeOrgId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}, hostName: ${JSON.stringify(hostName)}`);
            return {
                status: HttpStatusCode.BadRequest,
                message: 'organizations must be a non-empty array'
            };
        }

        if (!veracodeOrganizationId || !veracodeUserId) {
            logger.error(`[linkMarketplaceOrganizations] Missing Veracode credentials from principal, hostName: ${JSON.stringify(hostName)}`);
            return {
                status: HttpStatusCode.Unauthorized,
                message: 'Invalid Veracode credentials'
            };
        }

        // Validate each organization has required fields
        const requiredFields = ['scmOrgId', 'scmOrgName', 'scmAppInstallId'];
        const invalidOrg = organizations.find((org, index) => {
            const missingField = requiredFields.find(field => !org[field]);
            if (missingField) {
                logger.error(`[linkMarketplaceOrganizations] Organization ${JSON.stringify(index + 1)} missing required field '${JSON.stringify(missingField)}'. Organization: ${JSON.stringify(org)}`);
            }
            return missingField;
        });

        if (invalidOrg) {
            const missingField = requiredFields.find(field => !invalidOrg[field]);
            logger.error(`[linkMarketplaceOrganizations] Invalid organizations payload. Missing field '${missingField}'. Expected fields: ${JSON.stringify(requiredFields)}, Received: ${JSON.stringify(organizations)}`);
            return {
                status: HttpStatusCode.BadRequest,
                message: `Organizations must contain required fields: ${requiredFields.join(', ')}`
            };
        }

        logger.info(`[linkMarketplaceOrganizations] Organization validation passed. All organizations contain required fields: ${JSON.stringify(requiredFields)}`);

        // Determine SCM provider based on hostName
        const scmProvider = hostName === appConfig().github_hostName ? ScmProvider.githubCloud : ScmProvider.githubGhes;

        // Process all organizations: update DB and sync installation manager (fire-and-forget)
        const organizationResults = await Promise.all(
            organizations.map(async (org) => {
                try {
                    const upsertResponse = await upsertOrganization({
                        organizationId: org.scmOrgId,
                        name: org.scmOrgName,
                        hostName: hostName,
                        veracodeOrganizationId: veracodeOrganizationId,
                        veracodeUserId: veracodeUserId,
                        linkStatus: LinkStatus.Linked
                    });

                    // Fire-and-forget: sync installation manager without awaiting
                    syncInstallationManager(
                        org.scmOrgName,
                        org.scmOrgId,
                        upsertResponse.installationId,
                        veracodeOrganizationId,
                        veracodeUserId,
                        scmProvider
                    ).catch(error => {
                        logger.error(`[linkMarketplaceOrganizations] Error syncing installation manager for organization ${JSON.stringify(org.scmOrgId)}: ${JSON.stringify(error.message)}, veracodeOrgId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);
                    });

                    return { success: true, organization: upsertResponse };
                } catch (error) {
                    logger.error(`Error processing organization ${JSON.stringify(org.scmOrgId)}: ${JSON.stringify(error.message)}, veracodeOrgId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);
                    return {
                        success: false,
                        organizationId: org.scmOrgId,
                        name: org.scmOrgName,
                        error: error instanceof Error ? error.message : String(error)
                    };
                }
            })
        );

        const linkedOrganizations = organizationResults.filter(r => r.success).map(r => r.organization);
        const failedOrganizations = organizationResults.filter(r => !r.success);
        const successCount = linkedOrganizations.length;
        const failureCount = failedOrganizations.length;

        logger.info(`[linkMarketplaceOrganizations] Organization processing completed. Success: ${JSON.stringify(successCount)}, Failed: ${JSON.stringify(failureCount)}, veracodeOrgId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);

        return {
            status: HttpStatusCode.Ok,
            message: `Successfully linked ${successCount} organization(s)${failureCount > 0 ? ` with ${failureCount} failure(s)` : ''}`,
            data: {
                successCount,
                failureCount,
                linkedOrganizations,
                failedOrganizations
            }
        };

    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        const errorStack = error instanceof Error ? error.stack : String(error);
        logger.error(`[linkMarketplaceOrganizations] Unexpected error in service. Error: ${JSON.stringify(errorMessage)}, Stack: ${JSON.stringify(errorStack)}, veracodeOrgId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}, organizations: ${JSON.stringify(organizations)}, hostName: ${JSON.stringify(hostName)}`, error);
        return {
            status: HttpStatusCode.InternalServerError,
            message: 'Unexpected error while linking marketplace organizations',
            error: errorMessage
        };
    }
};

module.exports = {
    configAppForHost,
    appExist,
    getConfigByHost,
    getJwtTokenAndConfig,
    getHostByVeracodeOrgId,
    getOrganizations,
    validateVeracodeCredentials,
    storeCredentials,
    setupOrganizationForScan,
    validateFields,
    handleInsert,
    fetchSecretDetailByHostName,
    addHostDetails,
    addProbotAppDetails,
    fetchAppDetailsByAuthCode,
    getStatusByOrganizationIds,
    updateOrganizationsCredentials,
    executeScheduledSecretsRemoval,
    addScanDetails,
    fetchGithubOrganizations,
    uninstallOrganizationEvent,
    executeManualScan,
    updateScanStatus,
    fetchAllRepositories,
    insertScanAuditDetails,
    updateScanAuditDetails,
    updateScanAuditAndScheduledScanStatus,
    getInstallationOctokitByAppInstallationId,
    getProbotInstance,
    linkMarketplaceOrganizations,
    uninstallOrganizations,
    deleteOrganizationRepositories
};