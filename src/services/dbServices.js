const { v4: uuidv4 } = require('uuid');
const logger = require("../utils/logging");
const { AppDataSource } = require("../db");
const Host = require("../entities/host.entity");
const ProbotApp = require("../entities/probotapp.entity");
const Secret = require("../entities/secret.entity");
const Organization = require("../entities/organization.entity");
const Scans = require("../entities/scans.entity");
const {encryptSensitiveFields, decryptSensitiveFields, removeNullAndUndefined} = require("../utils/util");
const { In, LessThan } = require("typeorm");
const {Status, AppStatus, LinkStatus} = require("../constant");
const appConfig = require("../app-config");
const { ScanAudit } = require('../entities/scanAudit.entity');

//ToDo make sure storeCredentials api call first before fetchAppDetailsByAuthCode
const upsertHost = async (data) => {
    return await AppDataSource.transaction(async (transactionManager) => {
        const hostRepository = transactionManager.getRepository(Host);

        const hostName = data.hostName || data.name;
        const type = appConfig().github_hostName === hostName ? 'cloud' : 'ghes';
        if (!hostName) {
            throw new Error("Host name is required");
        }

        let host = await hostRepository.findOne({
            where: {
                name: hostName,
                status: Status.Active,
            },
        });

        if (host) {
            logger.info(`Updating host details for hostName: ${JSON.stringify(hostName)}`);

            host = hostRepository.merge(host, {
                type: type,
                region: data.region,
                apiUrl: data.apiUrl,
                version: data.version,
                veracodeOrganizationId: data.veracodeOrganizationId,
                veracodeUserId: data.veracodeUserId,
                status: data.status || host.status,
            });
        } else {
            logger.info(`Inserting host detail for hostName: ${JSON.stringify(hostName)}`);

            host = hostRepository.create({
                name: hostName,
                type: type,
                region: data.region,
                apiUrl: data.apiUrl,
                version: data.version,
                veracodeOrganizationId: data.veracodeOrganizationId,
                veracodeUserId: data.veracodeUserId,
                status: data.status || Status.Active,
            });
        }

        const hostResult = await hostRepository.save(host);

        logger.info(
            `Host details upserted successfully for the ${JSON.stringify(hostName)} hostName.`
        );

        return hostResult;
    });
};



const insertProbotAppDetails = async (data) => {
    return await AppDataSource.transaction(async (transactionManager) => {

        if (!data?.hostId) {
            throw new Error("hostId is required");
        }

        const probotAppRepository =
            transactionManager.getRepository(ProbotApp);

        let probotAppDetail =
            await probotAppRepository.findOne({
                where: {
                    hostId: data.hostId,
                    status: Status.Active,
                },
            });

        const probotPayload = removeNullAndUndefined({
            hostId: data.hostId,

            owner: data.owner,
            appId: data.appId,
            name: data.name,
            slug: data.slug,

            privateKey: data.privateKey,
            webhookSecret: data.webhookSecret,
            clientSecret: data.clientSecret,

            permissions: data.permissions,
            events: data.events,

            status: data.status,
        });

        if (probotAppDetail) {

            logger.info(
                `Updating probot app detail for hostId: ${JSON.stringify(data.hostId)}`
            );

            probotAppDetail =
                probotAppRepository.merge(
                    probotAppDetail,
                    probotPayload
                );

        } else {

            logger.info(
                `Inserting probot app detail for hostId: ${JSON.stringify(data.hostId)}`
            );

            probotAppDetail =
                probotAppRepository.create(
                    probotPayload
                );
        }

        const encryptedProbotAppDetail =
            encryptSensitiveFields(probotAppDetail);

        const probotAppResult =
            await probotAppRepository.save(
                encryptedProbotAppDetail
            );

        logger.info(
            `ProbotApp details upserted successfully for hostId ${JSON.stringify(data.hostId)}.`
        );

        return probotAppResult;
    });
};

const removeUndefined = (obj) => {
    return Object.fromEntries(
        Object.entries(obj).filter(
            ([_, value]) => value !== undefined
        )
    );
};

const insertSecretData = async (data) => {

    return await AppDataSource.transaction(async (transactionManager) => {

        const hostName = data.hostName || data.name;

        if (!hostName) {
            throw new Error("Host name is required");
        }

        if (!data.organizationId) {
            throw new Error("Organization ID is required");
        }

        const organizationRepository =
            transactionManager.getRepository(Organization);

        const organization = await organizationRepository.findOne({
            where: {
                organizationId: data.organizationId,

                host: {
                    name: hostName,
                    status: Status.Active,
                },

                status: Status.Active,
            },

            relations: {
                secret: true,
            },
        });

        if (!organization) {
            throw new Error(
                `Organization not found for host ${hostName} and organizationId ${data.organizationId}`
            );
        }

        const secretRepository =
            transactionManager.getRepository(Secret);

        let secretDetail = organization.secret;

        const secretPayload = removeUndefined({
            veracodeApiId: data.veracodeApiId,
            veracodeApiKey: data.veracodeApiKey,
            scaToken: data.scaToken,
            accessToken: data.accessToken,
            status: data.status,
        });

        if (secretDetail) {

            logger.info(
                `Updating secret detail for organizationId: ${JSON.stringify(data.organizationId)}`
            );

            const decryptedSecret =
                decryptSensitiveFields(secretDetail);

            secretDetail = secretRepository.merge(
                decryptedSecret,
                secretPayload
            );

        } else {

            logger.info(
                `Inserting secret detail for organizationId: ${JSON.stringify(data.organizationId)}`
            );

            secretDetail = secretRepository.create({
                ...secretPayload,

                organization: {
                    id: organization.id,
                },
            });
        }

        const encryptedSecret =
            encryptSensitiveFields(secretDetail);

        const secretResult =
            await secretRepository.save(encryptedSecret);

        logger.info(
            `Secrets upserted successfully for organizationId ${JSON.stringify(data.organizationId)}.`
        );

        return secretResult;
    });
};

const fetchProbotAppDetailsByHostName = async (hostName) => {
    logger.info(`Retrieving probot app detail by ${JSON.stringify(hostName)} hostName from database`);

    if (!hostName)
        throw new Error("Host name is required");

    const hostRepository = AppDataSource.getRepository(Host);

    const hostData = await hostRepository.findOne({
        where: {
            name: hostName,
            status: Status.Active
        },
        relations: ["probotapp"],
        select: {
            id: true,
            name: true,
            apiUrl: true,
            type: true,
            region: true,
            probotapp: {
                id: true,
                appId: true,
                name: true,
                slug: true,
                privateKey: true,
                webhookSecret: true,
                clientSecret: true,
                permissions: true,
                events: true,
                status: true,
            },
        },
    });

    hostData?.probotapp?.slug
        ? logger.info(`Fetched ${JSON.stringify(hostData?.probotapp?.slug)} app details from database for ${JSON.stringify(hostName)} hostName`)
        : logger.info(`App details not found for ${JSON.stringify(hostName)} hostName`);

    return hostData;
};

const fetchSecretsByHostName = async (hostName, organizationId) => {
    logger.info(`Retrieving secret detail by ${JSON.stringify(hostName)} hostName from database.`);

    if (!hostName) {
        throw new Error("Host name is required");
    }
    if (!organizationId) {
        throw new Error("organizationId is required");
    }

    const organizationRepository =
        AppDataSource.getRepository(Organization);
    const organizationData =
        await organizationRepository.findOne({

            where: {
                organizationId: organizationId,

                host: {
                    name: hostName,
                    status: Status.Active,
                },

                status: Status.Active,
            },

            relations: {
                secret: true,
            },

            select: {
                id: true,

                secret: {
                    id: true,
                    veracodeApiId: true,
                    veracodeApiKey: true,
                    scaToken: true,
                    accessToken: true,
                    status: true,
                },
            },
        });

    const decryptedSecret = organizationData?.secret ? decryptSensitiveFields(organizationData?.secret) : null;
    const message = decryptedSecret ? `Successfully retrieved secret for the hostName ${JSON.stringify(hostName)}.` : `No secret record found for the hostName ${JSON.stringify(hostName)}.`
    logger.info(message);
    return decryptedSecret;
};

const upsertOrganization = async (data) => {
    logger.info(`Upserting ${JSON.stringify(data?.organizationName || data?.name)} organization data for host: ${JSON.stringify(data?.hostName)}`);
    const hostRepository = AppDataSource.getRepository(Host);
    const organizationRepository = AppDataSource.getRepository(Organization);
    const host = await hostRepository.findOne({
        where: {
            name: data.hostName,
            status: Status.Active,
        },
    });
    if (!host) {
        throw new Error(`Host not found for ${JSON.stringify(data.hostName)}`);
    }

    let organizationData = await organizationRepository.findOne({
        where: {
            hostId: host.id,
            organizationId: data.organizationId,
            status: Status.Active,
        },
    });
    if (organizationData) {
        organizationData = organizationRepository.merge(organizationData, data);
        logger.info(`Updating ${JSON.stringify(data?.organizationName || data?.name)} organization details for the hostName ${JSON.stringify(data.hostName)}.`);
    } else {
        data.installationId = uuidv4();
        data.hostId = host.id;
        organizationData = organizationRepository.create({...data});
        logger.info(`Inserting ${JSON.stringify(data?.organizationName || data?.name)} organization details for the hostName ${JSON.stringify(data.hostName)}.`);
    }
    organizationData = await organizationRepository.save(organizationData);
    logger.info(`${JSON.stringify(data?.organizationName || data?.name)} organization data upserted for host: ${JSON.stringify(data?.hostName)}`);
    return organizationData;
}

const fetchGhesHostByVeracodeOrgId = async (veracodeOrganizationId, veracodeUserId) => {
    logger.info(`Retrieving host/s based on the ${JSON.stringify(veracodeOrganizationId)} veracodeOrganizationId from database.`);
    const hostRepository = AppDataSource.getRepository(Host);

    const hosts = await hostRepository.find({
        where: {
            veracodeOrganizationId,
            status: Status.Active
        },
        relations: ["organizations"],
        select: {
            id: true,
            name: true,
            organizations: {
                id: true,
                name: true,
                appStatus: true,
            },
        },
    });

    logger.info(`Fetched ${hosts.length} host(s) for veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}`);
    return hosts;
};

const fetchOrganizationDetails = async (hostName) => {
    logger.info(`Retrieving organization/s based on the ${JSON.stringify(hostName)} hostName from database`);
    const hostRepository = AppDataSource.getRepository(Host);
    const hostOrganizations = await hostRepository.findOne({
        where: {name: hostName, status: Status.Active},
        relations: ["organizations"],
        select: {
            id: true,
            name: true,
            organizations: {
                id: true,
                name: true,
                appStatus: true,
                organizationId: true,
                installationId: true,
                path: true,
                reason: true,
                status: true,
                created_date: true,
                updated_date: true,
            },
        }
    });
    logger.info(`Fetched ${hostOrganizations?.organizations?.length || 0} organization/s from database for hostName: ${JSON.stringify(hostName)}`);
    return hostOrganizations?.organizations || [];
};


const fetchOrganizationDetailsById = async (hostName, organizationIds, veracodeOrganizationId, veracodeUserId) => {
    logger.info(`Retrieving organization/s based on the ${JSON.stringify(organizationIds)} ids for ${JSON.stringify(hostName)} hostName from database`);
    const hostRepository = AppDataSource.getRepository(Host);
    const hostDetail = await hostRepository.findOne({
        where: {
            name: hostName,
            status: Status.Active
        }
    });

    if (!hostDetail) {
        logger.warn(`No host found for ${JSON.stringify(hostName)}`);
        return [];
    }

    const organizationRepository = AppDataSource.getRepository(Organization);
    const whereCondition = {
        organizationId: In(organizationIds),

        host: {
            name: hostName,
            status: Status.Active,
        },

        status: Status.Active,
    };
    if (veracodeOrganizationId) {
        whereCondition.veracodeOrganizationId =
            veracodeOrganizationId;
    }

    if (veracodeUserId) {
        whereCondition.veracodeUserId =
            veracodeUserId;
    }
    const organizations = await organizationRepository.find({
        where: whereCondition,
        select: {
            id: true,
            name: true,
            appStatus: true,
            organizationId: true,
            appInstallationId: true,
            path: true,
            reason: true
        },
        relations: {
            host: true,
        },
    });

    logger.info(`Fetched ${organizations?.length || 0} based on the ${JSON.stringify(organizationIds)} ids for hostName: ${JSON.stringify(hostName)}`);
    return organizations || [];
};

const updateGhesHostById = async (hostId, hostName, dataToUpdate) => {
    logger.info(`Updating host data with ${JSON.stringify(dataToUpdate)} for hostId: ${JSON.stringify(hostId)}, host: ${JSON.stringify(hostName)}`);

    const hostRepository = AppDataSource.getRepository(Host);

    const result = await hostRepository.update(
        {
            id: hostId,
            status: Status.Active,
        },
        dataToUpdate
    );

    if (result.affected === 0) {
        logger.warn(`No active host details found for hostId: ${JSON.stringify(hostId)}`);
        return;
    }

    logger.info(`Successfully updated ${result.affected} host detail(s) for hostId: ${JSON.stringify(hostId)} of host: ${JSON.stringify(hostName)}`);

    return result;
};

const updateOrganizationsByHostId = async (
    hostId,
    hostName,
    dataToUpdate
) => {
    logger.info(
        `Updating organization data with ${JSON.stringify(
            dataToUpdate
        )} for hostId: ${JSON.stringify(hostId)}, host: ${JSON.stringify(hostName)}`
    );

    const organizationRepository =
        AppDataSource.getRepository(Organization);

    const result = await organizationRepository.update(
        {
            hostId,
            status: Status.Active,
        },
        dataToUpdate
    );

    if (result.affected === 0) {
        logger.warn(
            `No active organizations found for hostId: ${JSON.stringify(hostId)}`
        );
        return;
    }

    logger.info(
        `Successfully updated ${result.affected} organization(s) for hostId: ${JSON.stringify(hostId)} of host: ${JSON.stringify(hostName)}`
    );

    return result;
};

const updateProbotAppDetailsByHostId = async (
    hostId,
    hostName,
    dataToUpdate
) => {
    logger.info(
        `Updating probot app details with ${JSON.stringify(
            dataToUpdate
        )} for hostId: ${JSON.stringify(hostId)}, host: ${JSON.stringify(hostName)}`
    );

    const probotAppRepository =
        AppDataSource.getRepository(ProbotApp);

    const result = await probotAppRepository.update(
        {
            hostId,
            status: Status.Active,
        },
        dataToUpdate
    );

    if (result.affected === 0) {
        logger.warn(
            `No active probot app details found for hostId: ${JSON.stringify(hostId)} of host: ${JSON.stringify(hostName)}`
        );
        return;
    }

    logger.info(
        `Successfully updated ${result.affected} probot app detail(s) for hostId: ${JSON.stringify(hostId)} of host: ${JSON.stringify(hostName)}`
    );

    return result;
};

const updateSecretByHostId = async (
    hostId,
    hostName,
    dataToUpdate
) => {
    logger.info(
        `Updating secret details with ${JSON.stringify(
            dataToUpdate
        )} for hostId: ${JSON.stringify(hostId)}, host: ${JSON.stringify(hostName)}`
    );

    const organizationRepository =
        AppDataSource.getRepository(Organization);

    const secretRepository =
        AppDataSource.getRepository(Secret);

    const organizations = await organizationRepository.find({
        where: {
            hostId,
            status: Status.Active,
        },
        relations: ["secret"],
    });

    const secretIds = organizations
        .filter(org => org.secret?.id)
        .map(org => org.secret.id);

    if (secretIds.length === 0) {
        logger.warn(
            `No active secret details found for hostId: ${JSON.stringify(hostId)} of host: ${JSON.stringify(hostName)}`
        );
        return;
    }

    const result = await secretRepository
        .createQueryBuilder()
        .update(Secret)
        .set(dataToUpdate)
        .where("id IN (:...secretIds)", { secretIds })
        .execute();

    logger.info(
        `Successfully updated ${result.affected} secret detail(s) for hostId: ${JSON.stringify(hostId)} of host: ${JSON.stringify(hostName)}`
    );

    return result;
};

const fetchSecret = async (hostName, veracodeOrganizationId) => {
    logger.info(
        `Retrieving secret detail by ${JSON.stringify(hostName)} hostName from database`
    );

    if (!hostName) {
        throw new Error("Host name is required");
    }

    const organizationRepository =
        AppDataSource.getRepository(Organization);

    const organizationData = await organizationRepository.findOne({
        where: {
            host: {
                name: hostName,
                status: Status.Active,
            },

            veracodeOrganizationId,
            status: Status.Active,
        },

        relations: {
            secret: true,
        },

        select: {
            id: true,

            secret: {
                id: true,
                accessToken: true,
                status: true,
            },
        },
    });

    if (!organizationData) {
        logger.warn(
            `No organization found for host ${JSON.stringify(hostName)} and veracodeOrganizationId ${JSON.stringify(veracodeOrganizationId)} to fetch the secret`
        );

        return null;
    }

    if (!organizationData.secret) {
        logger.warn(
            `No secret found for host ${JSON.stringify(hostName)} and veracodeOrganizationId ${JSON.stringify(veracodeOrganizationId)}`
        );

        return null;
    }

    logger.info(
        `Fetched secret details from database for ${JSON.stringify(hostName)} hostName`
    );

    return organizationData.secret;
};

const removeSecretsByUpdatedDate = async (removalTime) => {
    logger.info(`Checking for secrets to delete older than: ${JSON.stringify(removalTime)}`);

    const secretRepository = AppDataSource.getRepository(Secret);

    try {
        const secrets = await secretRepository.find({
            where: {
                updated_date: LessThan(removalTime),
            },
            relations: {
                organization: {
                    host: true,
                },
            },
            select: {
                id: true,
                updated_date: true,
                status: true,
                organization: {
                    id: true,
                    name: true,
                    organizationId: true,
                    installationId: true,
                    host: {
                        id: true,
                        name: true,
                    },
                },
            },
        });

        if (!secrets || secrets.length === 0) {
            logger.info(`No secrets are eligible for deletion`);

            return {
                success: false,
                deletedCount: 0,
                message: `No secrets are eligible for deletion`,
            };
        }

        const secretIds = secrets.map((secret) => secret.id);

        const organizationData = secrets.map((secret) => ({
            secretId: secret.id,
            updatedDate: secret.updated_date,
            organizationName: secret.organization?.name,
            organizationId: secret.organization?.organizationId,
            installationId: secret.organization?.installationId,
            hostName: secret.organization?.host?.name,
        }));

        logger.info(
            `Eligible secret(s) found for deletion. Count: ${secrets.length}. Details: ${JSON.stringify(organizationData)}`
        );

        const deleteSecrets = await secretRepository.delete({
            id: In(secretIds),
        });

        if (deleteSecrets?.affected > 0) {
            const organizationLog = organizationData
                .map((org) => {
                    return `${org.organizationName || "Unknown Organization"} ` +
                        `(orgId: ${org.organizationId || "Unknown"}, ` +
                        `installationId: ${org.installationId || "Unknown"}, ` +
                        `host: ${org.hostName || "Unknown Host"}, ` +
                        `secretId: ${org.secretId})`;
                })
                .join(", ");

            logger.info(
                `Secret(s) deleted successfully. Deleted count: ${deleteSecrets.affected}. Organization(s): ${organizationLog}`
            );

            return {
                success: true,
                deletedCount: deleteSecrets.affected,
                message: `Secret(s) deleted successfully`,
            };
        }

        logger.info(`No secrets were deleted`);

        return {
            success: false,
            deletedCount: 0,
            message: `No secrets were deleted`,
        };
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const errorStack = error instanceof Error ? error.stack : undefined;

        logger.error(
            `Error while deleting secrets older than ${JSON.stringify(removalTime)}. Error: ${JSON.stringify(errorMessage)}`,
            errorStack
        );

        throw error;
    }
};

const upsertScans = async (data) => {
    try {
        logger.info(`Upserting ${JSON.stringify(data?.organization_name)} organization data for repo: ${JSON.stringify(data?.repository_name)} sha: ${JSON.stringify(data?.sha)} scan_type: ${JSON.stringify(data?.scan_type)}`);
        const scanRepository = AppDataSource.getRepository(Scans);

        let scanData = await scanRepository.findOne({
            where: {scan_type:data.scan_type, organization_name: data.organization_name, repository_name: data.repository_name, sha: data.sha},
            order: {
                id: 'DESC'
            }
        });

        if (scanData) {
            if (!data.workflow_run_id || !data.check_run_id && data.scan_type !== 'veracode-fix-for-sca' || !data.workflow_completed_time || !data.workflow_status) {
                logger.info(`upsertScans fn - Missing required details for ${JSON.stringify(data?.organization_name)} organization data for
                    repo: ${JSON.stringify(data?.repository_name)} sha: ${JSON.stringify(data?.sha)} scan_type: ${JSON.stringify(data?.scan_type)} -
                    workflow run id ${JSON.stringify(data.workflow_run_id)}, check run ID - ${JSON.stringify(data.check_run_id)}, completed time ${JSON.stringify(data.workflow_completed_time)}
                    workflow_status ${JSON.stringify(data.workflow_status)}`);
                    return;
            }
            let updateQryResp = await scanRepository.update(
                                    {scan_type:data.scan_type, organization_name: data.organization_name, 
                                    repository_name: data.repository_name, sha: data.sha, workflow_status: Status.InProgress},
                                    {workflow_run_id: data.workflow_run_id, check_run_id: data.check_run_id, 
                                    workflow_completed_time: data.workflow_completed_time, workflow_status: data.workflow_status}
                                );
            logger.info(`Updated ${JSON.stringify(data?.organization_name)} organization details for repo: ${JSON.stringify(data?.repository_name)}
                        sha: ${JSON.stringify(data?.sha)} scan_type: ${JSON.stringify(data?.scan_type)}, Query response ${JSON.stringify(updateQryResp)}`);
        } else {
            let insQryResp = await scanRepository.save(data);
            logger.info(`Inserted ${JSON.stringify(data?.organization_name)} organization details for repo: ${JSON.stringify(data?.repository_name)} sha: ${JSON.stringify(data?.sha)}
                        scan_type: ${JSON.stringify(data?.scan_type)}, Query response - ${JSON.stringify(insQryResp)}`);
        }

    } catch (error) {
        logger.warn(`Error while upsert Scan data for ${JSON.stringify(data?.organization_name)}/${JSON.stringify(data?.repository_name)}, error - ${JSON.stringify(error)}`)
    }
}

const upsertBulkOrganizations = async (organizations, hostName, veracodeOrganizationId, veracodeUserId) => {
    logger.info(`Upserting ${organizations.length} organizations for hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);
    try {
        const hostRepository = AppDataSource.getRepository(Host);
        const organizationRepository = AppDataSource.getRepository(Organization);

        const host = await hostRepository.findOne({
            where: {
                name: hostName,
                status: Status.Active
            },
        });
        if (!host) {
            logger.error(`Host not found for hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);
            throw new Error(`Host not found for ${JSON.stringify(hostName)}`);
        }

        const organizationDataToUpsert = organizations.map(org => {
            return {
                ...org,
                hostId: host.id,
                installationId: org?.installationId || uuidv4()
            };
        });

        await organizationRepository.upsert(organizationDataToUpsert, ['installationId']);
        logger.info(`Successfully upserted ${organizations.length} organizations for hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);
    } catch (error) {
        logger.error(`Error while upserting organizations for hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}: ${JSON.stringify(error.stack || error.message || error)}`);
        throw error;
    }
}

const fetchOrganizationsByAppStatusAndOrgIds = async (hostName, veracodeOrganizationId, veracodeUserId, appStatus, organizationIds) => {
    logger.info(`Retrieving organization/s based on hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)} from database`);
    try {
        const hostRepository = AppDataSource.getRepository(Host);
        const host = await hostRepository.findOne({
            where: {
                name: hostName,
                status: Status.Active
            }
        });

        if (!host) {
            logger.warn(`No host found for ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);
            return [];
        }
        const organizationRepository = AppDataSource.getRepository(Organization);
        const organizations = await organizationRepository.find({
            where: { hostId: host.id, status: Status.Active, appStatus, organizationId: In(organizationIds)  },
            select: {
                id: true,
                name: true,
                appStatus: true,
                linkStatus: true,
                organizationId: true,
                installationId: true,
                appInstallationId: true,
                path: true,
                reason: true,
                status: true,
                created_date: true,
                updated_date: true,
            }
        });
        
        logger.info(`Fetched ${organizations?.length || 0} organization/s from database for hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);
        return organizations || [];
    } catch (error) {
        logger.error(`Error while fetching organizations from database for hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}: ${JSON.stringify(error.stack || error.message || error)}`);
        return [];
    }
};

const fetchAllOrganizationsFromDB= async (hostName, veracodeOrganizationId, veracodeUserId) => {
    logger.info(`Retrieving organizations from database: hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);
    try {
        const hostRepository = AppDataSource.getRepository(Host);
        const host = await hostRepository.findOne({
            where: {
                name: hostName,
                status: Status.Active
            }
        });

        if (!host) {
            logger.warn(`No host found: hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);
            return [];
        }
        const organizationRepository = AppDataSource.getRepository(Organization);
        const organizations = await organizationRepository.find({
            where: { hostId: host.id, status: Status.Active, veracodeOrganizationId },
            select: {
                id: true,
                name: true,
                appStatus: true,
                linkStatus: true,
                organizationId: true,
                installationId: true,
                appInstallationId: true,
                path: true,
                reason: true,
                status: true,
                created_date: true,
                updated_date: true,
            }
        });

        logger.info(`Fetched ${organizations?.length || 0} organizations from database: hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}`);
        return organizations || [];
    } catch (error) {
        logger.error(`Error fetching organizations from database: hostName: ${JSON.stringify(hostName)}, veracodeOrganizationId: ${JSON.stringify(veracodeOrganizationId)}, veracodeUserId: ${JSON.stringify(veracodeUserId)}, error: ${JSON.stringify(error.message || error)}`);
        return [];
    }
};

const getScansForSha = async (sha, hostName, organizationName, repositoryName) => {
    try {
        logger.info(`Fetching all scans for SHA: ${JSON.stringify(sha)}, hostName: ${JSON.stringify(hostName)}, organizationName: ${JSON.stringify(organizationName)}, repositoryName: ${JSON.stringify(repositoryName)}`);
        const scanRepository = AppDataSource.getRepository(ScanAudit);

        const scans = await scanRepository.find({
            where: {
                commitSha: sha,
                hostName: hostName,
                repositoryName: repositoryName
            }
        });

        logger.info(`Found ${scans.length} scans for SHA: ${JSON.stringify(sha)}, hostName: ${JSON.stringify(hostName)}, organizationName: ${JSON.stringify(organizationName)}, repositoryName: ${JSON.stringify(repositoryName)}`);
        return scans;
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        logger.error(`Error while fetching scans for SHA: ${JSON.stringify(sha)}, hostName: ${JSON.stringify(hostName)}, organizationName: ${JSON.stringify(organizationName)}, repositoryName: ${JSON.stringify(repositoryName)}, error: ${JSON.stringify(errorMessage)}`, error);
        return [];
    }
};

const fetchOrganizationDetailById = async (
    hostName,
    organizationId,
    installationId
) => {
    try {
        logger.info(`Retrieving organization for organizationId: ${JSON.stringify(organizationId)}, installationId: ${JSON.stringify(installationId || "not provided")}, hostName: ${JSON.stringify(hostName)}`);

        if (!hostName || !organizationId) {
            logger.error(`Missing required fields while fetching organization. hostName: ${JSON.stringify(hostName)}, organizationId: ${JSON.stringify(organizationId)}`);
            return null;
        }

        const organizationRepository = AppDataSource.getRepository(Organization);

        const whereCondition = {
            organizationId,
            host: {
                name: hostName,
                status: Status.Active,
            },
            status: Status.Active,
        };

        // Use appInstallationId if this is the actual entity field name
        if (installationId) {
            whereCondition.installationId = installationId;
        }

        const organization = await organizationRepository.findOne({
            where: whereCondition,
            select: {
                id: true,
                name: true,
                appStatus: true,
                organizationId: true,
                appInstallationId: true,
                path: true,
                reason: true,
            },
            relations: {
                host: true,
            },
        });

        if (!organization) {
            logger.info(
                `No active organization found for organizationId: ${JSON.stringify(organizationId)}, installationId: ${JSON.stringify(installationId || "not provided")}, hostName: ${JSON.stringify(hostName)}`
            );
            return null;
        }

        logger.info(
            `Fetched organization details for organizationId: ${JSON.stringify(organizationId)}, organizationName: ${JSON.stringify(organization.name)}, hostName: ${JSON.stringify(hostName)}`
        );

        return organization;
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);

        logger.error(
            `Failed to fetch organization details for organizationId: ${JSON.stringify(organizationId)}, hostName: ${JSON.stringify(hostName)}. Error: ${JSON.stringify(errorMessage)}`,
            error instanceof Error ? error.stack : undefined
        );

        return null;
    }
};

const fetchVeracodeOrgIdByOrgId = async (organizationId) => {
    try {
        if (!organizationId) {
            return null;
        }

        const organizationRepository = AppDataSource.getRepository(Organization);
        const organizationData = await organizationRepository.findOne({
            where: {
                organizationId: organizationId,
                status: Status.Active,
            },
            select: {
                veracodeOrganizationId: true,
            },
        });

        return organizationData?.veracodeOrganizationId || null;
    } catch (error) {
        logger.error(`Error fetching veracodeOrgId for organizationId ${JSON.stringify(organizationId)}: ${JSON.stringify(error.message)}`);
        return null;
    }
};

const fetchOrganizationByOrgId = async (organizationId) => {
    logger.info(`Retrieving organization detail by organizationID: ${JSON.stringify(organizationId)} from database.`);

    try {
        if (!organizationId) {
            throw new Error("organizationId is required");
        }

        const organizationRepository = AppDataSource.getRepository(Organization);
        const organizationData = await organizationRepository.findOne({
                where: {
                    organizationId: organizationId,
                    status: Status.Active,
                },
                relations: {
                    host: true
                },
                select: {
                    id: true,
                    name: true,
                    organizationId: true,
                    installationId: true,
                    appInstallationId: true,
                    appStatus: true,
                    status: true,
                    host: {
                        id: true,
                        name: true
                    },
                },
            });

        if (!organizationData) {
            logger.warn(`Organization not found for organizationID ${JSON.stringify(organizationId)}.`);
            return null;
        }
        logger.info(`Successfully retrieved Organization for organizationID ${JSON.stringify(organizationId)}.`);
        return organizationData;
    } catch (error) {
        logger.error(`Error retrieving Organization for organizationID ${JSON.stringify(organizationId)}: ${JSON.stringify(error.message)}`);
        throw error;
    }
};


const insertScanAudit = async (data) => {
    return await AppDataSource.transaction(async (transactionManager) => {
        const scanAuditRepository = transactionManager.getRepository(ScanAudit);

        if (!data?.commitSha || !data?.scanType) {
            throw new Error(
                `commitSha and scanType are required for ScanAudit insert. Params: ${JSON.stringify({
                    commitSha: data?.commitSha,
                    scanType: data?.scanType,
                    repositoryId: data?.repositoryId,
                    repositoryName: data?.repositoryName,
                    organization: data?.organization,
                })}`
            );
        }

        const scanAuditPayload = removeNullAndUndefined({
            scanType: data.scanType,
            hostName: data.hostName,
            installationId: data.installationId,
            organization: data.organization,
            organizationId: data.organizationId,
            repositoryName: data.repositoryName,
            repositoryId: data.repositoryId,
            branch: data.branch,
            commitSha: data.commitSha,
            workflowDispatchTime: data.workflowDispatchTime,
            workflowTriggerType: data.workflowTriggerType,
            workflowStatus: data.workflowStatus,
            workflowConclusion: data.workflowConclusion
        });

        try {
            logger.info(`Inserting scan audit record with params: ${JSON.stringify(scanAuditPayload)}`);

            const scanAudit = scanAuditRepository.create(scanAuditPayload);
            const scanAuditResult = await scanAuditRepository.save(scanAudit);

            logger.info(
                `Scan audit record inserted successfully with params: ${JSON.stringify({
                    ...scanAuditPayload,
                    scanAuditId: scanAuditResult?.id,
                })}`
            );

            return scanAuditResult;
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            const errorStack = error instanceof Error ? error.stack : undefined;

            logger.error(
                `Error while inserting scan audit record with params: ${JSON.stringify({
                    ...scanAuditPayload,
                    error: errorMessage,
                })}`,
                errorStack
            );

            throw error;
        }
    });
};

const updateScanAudit = async (data) => {

    return await AppDataSource.transaction(async (transactionManager) => {
        const scanAuditRepository = transactionManager.getRepository(ScanAudit);

        const whereCondition = {
                  commitSha: data.commitSha,
                  scanType: data.scanType
              };

        const scanAuditUpdatePayload = removeNullAndUndefined(data);

        try {
            logger.info(`Updating scan audit record with params: ${JSON.stringify(scanAuditUpdatePayload)}`);

            const existingScanAudit = await scanAuditRepository.findOne({
                where: whereCondition,
            });

            if (!existingScanAudit) {
                logger.warn(`Scan audit record not found for update. Params: ${JSON.stringify(data)}`);
                return;
            }

            const mergedScanAudit = scanAuditRepository.merge(
                existingScanAudit,
                scanAuditUpdatePayload
            );
            
            const scanAuditResult = await scanAuditRepository.save(mergedScanAudit);

            logger.info(
                `Scan audit record updated successfully with params: ${JSON.stringify({
                    ...scanAuditResult,
                    scanAuditId: scanAuditResult?.id,
                })}`
            );

            return scanAuditResult;
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            const errorStack = error instanceof Error ? error.stack : undefined;

            logger.error(
                `Error while updating scan audit record with params: ${JSON.stringify({
                    ...scanAuditUpdatePayload,
                    error: errorMessage,
                })}`,
                errorStack
            );

            throw error;
        }
    });
};

module.exports = {
    upsertHost,
    insertProbotAppDetails,
    fetchProbotAppDetailsByHostName,
    insertSecretData,
    fetchSecretsByHostName,
    upsertOrganization,
    fetchGhesHostByVeracodeOrgId,
    fetchOrganizationDetails,
    fetchOrganizationDetailsById,
    fetchVeracodeOrgIdByOrgId,
    updateGhesHostById,
    updateOrganizationsByHostId,
    updateProbotAppDetailsByHostId,
    updateSecretByHostId,
    fetchSecret,
    removeSecretsByUpdatedDate,
    upsertScans,
    upsertBulkOrganizations,
    fetchOrganizationsByAppStatusAndOrgIds,
    getScansForSha,
    fetchOrganizationDetailById,
    fetchOrganizationByOrgId,
    insertScanAudit,
    updateScanAudit,
    fetchAllOrganizationsFromDB
};