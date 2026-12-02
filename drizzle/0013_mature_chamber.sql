CREATE TABLE `submission_blocks` (
	`id` int AUTO_INCREMENT NOT NULL,
	`kind` enum('email','user') NOT NULL,
	`value` varchar(320) NOT NULL,
	`reason` text,
	`createdAt` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `submission_blocks_id` PRIMARY KEY(`id`),
	CONSTRAINT `submission_block_identity` UNIQUE(`kind`,`value`)
);
--> statement-breakpoint
CREATE TABLE `submission_request_limits` (
	`key` varchar(128) NOT NULL,
	`count` int NOT NULL DEFAULT 0,
	`resetAt` bigint NOT NULL,
	CONSTRAINT `submission_request_limits_key` PRIMARY KEY(`key`)
);
